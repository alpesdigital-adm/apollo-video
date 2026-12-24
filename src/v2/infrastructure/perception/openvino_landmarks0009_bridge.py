"""Offline landmark bridge for W70: OMZ landmarks-regression-retail-0009 on crops of detector boxes.

stdin: one JSON request naming PNG frames inside one directory (path name, SHA-256) and the crops to take (frame id + normalized box).
stdout: one JSON response. The model is read from two pinned files; frames, bridge and interpreter are re-hashed here and again by the
caller. Nothing is downloaded and nothing is written. Third-party modules are imported inside main().

The bridge returns the RAW 40-byte output tensor (base64) of every crop. It decides nothing about faces: the caller decodes the bytes
with its own twin of the policy (finite, inside [0, 1], plausible), so a bridge that disagrees with the policy cannot publish a landmark.

Operating point (never tuned here): the crop is the detector box covering whole pixels (floor of the low edge, ceil of the high edge, clamped
to the frame), BGR, direct INTER_LINEAR resize to 48x48, NCHW float32, values 0-255. The model card asks for a tight face crop.
"""

import base64
import hashlib
import json
import math
import sys
import time
from pathlib import Path

PROTOCOL = "apollo-face-landmarks/v1"
MODEL = {"name": "landmarks-regression-retail-0009", "xml_bytes": 43654, "bin_bytes": 762464, "input": 48,
         "xml_sha256": "636c547fd4d784d81be1be7bafc6376396aae60fa8e91664566ddc562f993f2c",
         "bin_sha256": "0700711ab6d1a738cc16fafda2b040de8e9e0cc8b13430ee3ddd6abbe8c81969"}
OUTPUT_BYTES = 40
MAX_FRAMES = 200
MAX_CROPS = 400
MAX_FRAME_BYTES = 16_000_000
MAX_IMAGE_DIMENSION = 8192
MAX_IMAGE_PIXELS = 16_000_000
MAX_REQUEST_BYTES = 2_000_000
MIN_CROP_PIXELS = 2
HEX = set("0123456789abcdef")


def fail(code):
    print(json.dumps({"protocol": PROTOCOL, "error": code}), flush=True)
    raise SystemExit(1)


def sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def is_hex64(value):
    return isinstance(value, str) and len(value) == 64 and all(char in HEX for char in value)


def png_dimensions(raw):
    if len(raw) >= 24 and raw[:8] == b"\x89PNG\r\n\x1a\n" and raw[12:16] == b"IHDR":
        return int.from_bytes(raw[16:20], "big"), int.from_bytes(raw[20:24], "big")
    raise ValueError("FRAME_FORMAT_UNSUPPORTED")


def valid_box(box):
    return (isinstance(box, list) and len(box) == 4 and all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and 0 <= v <= 1 for v in box)
            and box[0] < box[2] and box[1] < box[3])


def read_request():
    payload = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
    if len(payload) > MAX_REQUEST_BYTES:
        fail("REQUEST_TOO_LARGE")
    try:
        request = json.loads(payload)
    except (ValueError, UnicodeDecodeError):
        fail("INVALID_REQUEST_JSON")
    if not isinstance(request, dict) or request.get("protocol") != PROTOCOL:
        fail("INVALID_REQUEST_PROTOCOL")
    directory = request.get("framesDirectory")
    frames = request.get("frames")
    crops = request.get("crops")
    if not isinstance(directory, str) or not Path(directory).is_absolute() or not Path(directory).is_dir():
        fail("INVALID_FRAMES_DIRECTORY")
    if not isinstance(frames, list) or not 1 <= len(frames) <= MAX_FRAMES:
        fail("FRAME_COUNT_OUT_OF_RANGE")
    if not isinstance(crops, list) or not 1 <= len(crops) <= MAX_CROPS:
        fail("CROP_COUNT_OUT_OF_RANGE")
    root = Path(directory).resolve()
    ids = set()
    for entry in frames:
        ident = entry.get("id") if isinstance(entry, dict) else None
        name = entry.get("file") if isinstance(entry, dict) else None
        digest = entry.get("sha256") if isinstance(entry, dict) else None
        if (not isinstance(ident, str) or not 1 <= len(ident) <= 80 or ident in ids or not isinstance(name, str) or len(name) > 80 or
                "/" in name or "\\" in name or not name.endswith(".png") or not is_hex64(digest)):
            fail("INVALID_FRAME_ENTRY")
        ids.add(ident)
        path = root / name
        if path.is_symlink() or path.resolve().parent != root or not path.is_file():
            fail("FRAME_PATH_REJECTED")
    crop_ids = set()
    for crop in crops:
        if (not isinstance(crop, dict) or not isinstance(crop.get("id"), str) or not 1 <= len(crop["id"]) <= 80 or crop["id"] in crop_ids or
                crop.get("frameId") not in ids or not valid_box(crop.get("boxXYXY"))):
            fail("INVALID_CROP_ENTRY")
        crop_ids.add(crop["id"])
    return root, frames, crops


def compile_model(ov, model_dir):
    xml, binary = Path(model_dir) / (MODEL["name"] + ".xml"), Path(model_dir) / (MODEL["name"] + ".bin")
    for path, size, digest in ((xml, MODEL["xml_bytes"], MODEL["xml_sha256"]), (binary, MODEL["bin_bytes"], MODEL["bin_sha256"])):
        if not path.is_file() or path.stat().st_size != size or sha256_file(path) != digest:
            fail("MODEL_HASH_MISMATCH")
    core = ov.Core()
    model = core.read_model(str(xml), str(binary))
    compiled = core.compile_model(model, "CPU", {"INFERENCE_NUM_THREADS": 2, "NUM_STREAMS": "1",
                                                "PERFORMANCE_HINT": "LATENCY", "INFERENCE_PRECISION_HINT": ov.Type.f32})
    size = MODEL["input"]
    if (list(compiled.input(0).shape) != [1, 3, size, size] or list(compiled.output(0).shape) != [1, 10, 1, 1] or
            compiled.input(0).get_element_type().get_type_name() != "f32" or
            compiled.get_property("INFERENCE_NUM_THREADS") != 2 or str(compiled.get_property("NUM_STREAMS")) != "1" or
            list(compiled.get_property("EXECUTION_DEVICES")) != ["CPU"]):
        fail("LANDMARK_CPU_CONFIG_INVALID")
    return compiled, compiled.create_infer_request()


def crop_rect(box, width, height):
    """The detector box covering whole pixels: floor of the low edge, ceil of the high edge, clamped to the frame."""
    x0 = max(0, min(width, math.floor(box[0] * width)))
    y0 = max(0, min(height, math.floor(box[1] * height)))
    x1 = max(0, min(width, math.ceil(box[2] * width)))
    y1 = max(0, min(height, math.ceil(box[3] * height)))
    return x0, y0, x1, y1


def infer(cv2, np, request, compiled, frame, rect):
    x0, y0, x1, y1 = rect
    if x1 - x0 < MIN_CROP_PIXELS or y1 - y0 < MIN_CROP_PIXELS:
        raise ValueError("CROP_TOO_SMALL")
    size = MODEL["input"]
    resized = cv2.resize(frame[y0:y1, x0:x1], (size, size), interpolation=cv2.INTER_LINEAR)
    blob = np.ascontiguousarray(resized.transpose(2, 0, 1)[None], dtype=np.float32)
    started = time.perf_counter_ns()
    request.infer({compiled.input(0): blob})
    infer_ms = (time.perf_counter_ns() - started) / 1e6
    output = np.asarray(request.get_output_tensor(0).data)
    if list(output.shape) != [1, 10, 1, 1] or str(output.dtype) != "float32" or output.dtype.byteorder not in ("<", "="):
        raise ValueError("LANDMARK_OUTPUT_TENSOR_INVALID")
    raw = output.tobytes(order="C")
    if len(raw) != OUTPUT_BYTES:
        raise ValueError("LANDMARK_OUTPUT_SIZE_INVALID")
    return {"rawOutputBase64": base64.b64encode(raw).decode("ascii"), "rawOutputSha256": hashlib.sha256(raw).hexdigest(), "inferMs": infer_ms}


def main():
    if len(sys.argv) != 4:
        fail("ARGUMENTS_REQUIRED")
    model_dir, expected_bridge, expected_python = sys.argv[1], sys.argv[2], sys.argv[3]
    bridge_sha256 = sha256_file(__file__)
    python_sha256 = sha256_file(sys.executable)
    if bridge_sha256 != expected_bridge or python_sha256 != expected_python:
        fail("RUNTIME_HASH_MISMATCH")
    if sys.byteorder != "little":
        fail("SYSTEM_BYTE_ORDER_UNSUPPORTED")
    root, frames, crops = read_request()

    import importlib.metadata
    import cv2
    import numpy as np
    import openvino as ov

    cv2.setNumThreads(2)
    cv2.ocl.setUseOpenCL(False)
    compiled, infer_request = compile_model(ov, model_dir)
    runtime = {"platform": sys.platform, "pythonVersion": "%d.%d" % sys.version_info[:2], "openvinoVersion": ov.get_version(),
               "openvinoPackageVersion": importlib.metadata.version("openvino"), "opencvVersion": cv2.__version__, "numpyVersion": np.__version__}
    started = time.perf_counter()
    decoded = {}
    frame_results = []
    for entry in frames:
        base = {"id": entry["id"], "file": entry["file"], "sha256": entry["sha256"]}
        try:
            raw_png = (root / entry["file"]).read_bytes()
            if not 0 < len(raw_png) <= MAX_FRAME_BYTES or hashlib.sha256(raw_png).hexdigest() != entry["sha256"]:
                raise ValueError("FRAME_HASH_OR_SIZE_MISMATCH")
            width, height = png_dimensions(raw_png)
            if width < 2 or height < 2 or width > MAX_IMAGE_DIMENSION or height > MAX_IMAGE_DIMENSION or width * height > MAX_IMAGE_PIXELS:
                raise ValueError("FRAME_DIMENSION_LIMIT")
            frame = cv2.imdecode(np.frombuffer(raw_png, dtype=np.uint8), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
            if frame is None or frame.dtype != np.uint8 or list(frame.shape) != [height, width, 3]:
                raise ValueError("FRAME_DECODE_FAILED")
            decoded[entry["id"]] = frame
            frame_results.append(dict(base, status="ok", reason=None, width=width, height=height))
        except (ValueError, OSError) as error:
            frame_results.append(dict(base, status="error", reason=str(error)[:100] if isinstance(error, ValueError) else "FRAME_READ_FAILED",
                                      width=None, height=None))
        except (cv2.error, RuntimeError):
            frame_results.append(dict(base, status="error", reason="FRAME_PROCESSING_FAILED", width=None, height=None))
    crop_results = []
    for crop in crops:
        frame = decoded.get(crop["frameId"])
        if frame is None:
            crop_results.append({"id": crop["id"], "status": "error", "reason": "FRAME_UNAVAILABLE"})
            continue
        height, width = frame.shape[:2]
        rect = crop_rect(crop["boxXYXY"], width, height)
        try:
            crop_results.append(dict(infer(cv2, np, infer_request, compiled, frame, rect), id=crop["id"], status="ok", reason=None, cropRect=list(rect)))
        except (ValueError, RuntimeError, cv2.error) as error:
            reason = str(error)[:60] if isinstance(error, ValueError) and str(error).isupper() else "LANDMARK_INFERENCE_FAILED"
            crop_results.append({"id": crop["id"], "status": "error", "reason": reason})
    print(json.dumps({"protocol": PROTOCOL, "bridgeSha256": bridge_sha256, "pythonSha256": python_sha256,
                      "model": {"xmlSha256": MODEL["xml_sha256"], "binSha256": MODEL["bin_sha256"], "inputSize": MODEL["input"]},
                      "runtime": runtime, "elapsedMs": (time.perf_counter() - started) * 1000.0, "frames": frame_results,
                      "crops": crop_results}), flush=True)


if __name__ == "__main__":
    main()
