-- The commit-time assertion of an operational State (`w66_assert_operational_state_v3`) took 5-9.5 s on a loaded machine for a State of a real
-- master (a cut over ~100 s of footage: State and Bundle of ~8.5 MB each, a normalization receipt of ~3.5 MB embedded in every entry), inside a
-- 10 s statement timeout. Profiling it (pg_stat_user_functions, auto_explain with nested statements, per-line marks) found no missing index and no
-- per-row loop over the statement's rows: the cost is the same multi-megabyte documents being re-parsed, re-expanded and re-compared several times
-- by one assertion. Six such repetitions are removed here; no check is added, removed, reordered or weakened, and no limit is raised.
--
--   1. `w66_version_render_references` expanded `p_state->'entries'` (two entries of ~4 MB each) twice per render row of the Version (once
--      to count, once per EXISTS), spilling every expansion to temporary files. The entries are now expanded once per call into two arrays
--      (variant ids, aspect ratios) and every render row is attributed against them. A NULL variant never matches, as before.
--   2. `w66_assert_editorial_binding_v1` re-validated the same sealed binding three times per cut (the State's own Command and each of the two
--      entries' materializations), each time re-reading the 8.5 MB source State. Its body is kept untouched under a new name; the entry point
--      the callers use reuses its verdict for the same binding and scope, in the same statement, with the same number of rows this transaction
--      has written to any table (the rule `w66_assert_operational_state_v3`, `w66_assert_normalization_v3` and
--      `w66_assert_creation_bundle_v2` already follow: any write changes the count, a new statement changes the timestamp, with track_counts
--      off nothing is reused, and a refused check raises, so no refusal is ever remembered).
--   3. `w66_assert_normalization_v3` read the whole ingest operation row (with its result document) only to compare `attempt`.
--   4. `w66_assert_editorial_materialization_v1` parsed the same 3.5 MB receipt again for every clip and for the audio of every clip. The
--      parsed receipt of the row just read is kept for the next read of the same row (same id, same call, same immutable text).
--   5. `w66_assert_child_command_state_v1` cast the parent State, the output bundle and the materialization (4-9 MB each) to jsonb 5-7 times
--      each; each is now parsed once per call.
--   6. `w66_assert_materialization_v3_historical` takes the same parsed-receipt reuse as 4.
CREATE OR REPLACE FUNCTION w66_version_render_references(p_state jsonb, p_version text, p_project text, p_workspace text) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE entry_count integer;entry_variants text[];entry_ratios text[];references_found jsonb:='[]'::jsonb;render_row record;attributed text;matches integer;
BEGIN
 -- The entries are expanded once. A State whose entries are not an array still fails here, as it did at the first expansion.
 SELECT coalesce(array_agg(state_entry.element->>'variantId' ORDER BY state_entry.ordinal),ARRAY[]::text[]),
  coalesce(array_agg(coalesce(state_entry.element#>>'{spec,output,aspectRatio}',state_entry.element#>>'{spec,effectiveSpec,output,aspectRatio}') ORDER BY state_entry.ordinal),ARRAY[]::text[])
  INTO entry_variants,entry_ratios FROM jsonb_array_elements(p_state->'entries') WITH ORDINALITY AS state_entry(element,ordinal);
 entry_count:=cardinality(entry_variants);
 FOR render_row IN
  SELECT 'proxy'::text AS kind,pr."outputArtifactId" AS artifact_id,pr."outputVariantId" AS variant_id,NULL::text AS ratio
   FROM project_proxy_render_operations pr JOIN public_operations po ON po.id=pr."operationId" AND po."workspaceId"=pr."workspaceId"
   WHERE pr."projectVersionId"=p_version AND pr."projectId"=p_project AND pr."workspaceId"=p_workspace AND po.status='succeeded'
  UNION ALL
  SELECT 'final'::text,fe."outputArtifactId",fe."outputVariantId",fe."outputAspectRatio"
   FROM project_final_export_operations fe JOIN public_operations po ON po.id=fe."operationId" AND po."workspaceId"=fe."workspaceId"
   WHERE fe."projectVersionId"=p_version AND fe."projectId"=p_project AND fe."workspaceId"=p_workspace AND po.status='succeeded'
 LOOP
  IF render_row.variant_id IS NOT NULL THEN
   IF (render_row.variant_id=ANY(entry_variants)) IS NOT TRUE THEN
    RAISE EXCEPTION 'W66 render names an output its Version does not carry' USING ERRCODE='23514';END IF;
   attributed:=render_row.variant_id;
  ELSIF render_row.kind='final' THEN
   SELECT count(*),min(carried.variant_id) INTO matches,attributed FROM unnest(entry_variants,entry_ratios) AS carried(variant_id,ratio)
    WHERE carried.ratio=render_row.ratio;
   IF matches<>1 THEN RAISE EXCEPTION 'W66 final export without a stated output matches no single output of its Version' USING ERRCODE='23514';END IF;
  ELSE
   IF entry_count<>1 THEN RAISE EXCEPTION 'W66 proxy render without a stated output cannot be attributed in a Version with several outputs' USING ERRCODE='23514';END IF;
   attributed:=entry_variants[1];
  END IF;
  references_found:=references_found||jsonb_build_array(jsonb_build_object('artifactId',render_row.artifact_id,'kind',render_row.kind,'sourceVersionId',p_version,'variantId',attributed));
 END LOOP;
 RETURN references_found;
END $$;

ALTER FUNCTION w66_assert_editorial_binding_v1(json,text,text,text,text) RENAME TO w66_assert_editorial_binding_unmemoized_v1;

CREATE FUNCTION w66_assert_editorial_binding_v1(p_binding json,p_project text,p_workspace text,p_parent text,p_result text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE memo_stamp text;memo_key text;memo_seen text;
BEGIN
 IF current_setting('track_counts')='on' AND p_binding IS NOT NULL AND p_project IS NOT NULL AND p_workspace IS NOT NULL THEN
  memo_stamp:=statement_timestamp()::text||':'||(SELECT coalesce(sum(x.n_tup_ins+x.n_tup_upd+x.n_tup_del),0) FROM pg_stat_xact_all_tables x WHERE x.schemaname='public')::text;
  -- The key is the whole sealed binding and the whole scope it is asserted in; an absent parent or result is its own value, never an empty one.
  memo_key:='|'||w66_v2_sha(p_binding::text)||','||p_project||','||p_workspace||','||coalesce('='||p_parent,'~')||','||coalesce('='||p_result,'~')||'|';
  memo_seen:=coalesce(current_setting('apollo.w66_editorial_binding_verified',true),'');
  IF split_part(memo_seen,E'\n',1)=memo_stamp AND position(memo_key in split_part(memo_seen,E'\n',2))>0 THEN RETURN;END IF;
 END IF;
 PERFORM w66_assert_editorial_binding_unmemoized_v1(p_binding,p_project,p_workspace,p_parent,p_result);
 IF memo_stamp IS NOT NULL THEN
  IF split_part(memo_seen,E'\n',1)=memo_stamp THEN PERFORM set_config('apollo.w66_editorial_binding_verified',memo_seen||memo_key,true);
  ELSE PERFORM set_config('apollo.w66_editorial_binding_verified',memo_stamp||E'\n'||memo_key,true);END IF;
 END IF;
END $$;

CREATE OR REPLACE FUNCTION public.w66_assert_normalization_v3(p_id text, p_project text, p_workspace text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE memo_stamp text;memo_key text;memo_seen text; n output_normalization_receipts%ROWTYPE;d jsonb;operation_attempt integer;e jsonb;slot text;audio jsonb;video jsonb;argv_expected jsonb;
BEGIN
 -- The same State is asserted through several paths (the materialization, the editorial binding, the child inventory) and each re-verifies every
 -- receipt it names. A receipt's verdict cannot change unless something was written, so it is reused for the same receipt, in the same statement,
 -- with the same number of rows this transaction has written to any table (the rule `w66_assert_operational_state_v3` already uses). Any write
 -- changes the count, a new statement changes the timestamp, and with track_counts off nothing is reused. A refused check raises: no refusal is remembered.
 IF current_setting('track_counts')='on' THEN
  memo_stamp:=statement_timestamp()::text||':'||(SELECT coalesce(sum(x.n_tup_ins+x.n_tup_upd+x.n_tup_del),0) FROM pg_stat_xact_all_tables x WHERE x.schemaname='public')::text;
  memo_key:='|'||p_id||','||p_project||','||p_workspace||'|';
  memo_seen:=coalesce(current_setting('apollo.w66_normalization_verified',true),'');
  IF split_part(memo_seen,E'\n',1)=memo_stamp AND position(memo_key in split_part(memo_seen,E'\n',2))>0 THEN RETURN;END IF;
 END IF;
 SELECT * INTO STRICT n FROM output_normalization_receipts WHERE id=p_id AND "projectId"=p_project AND "workspaceId"=p_workspace;
 d:=n."receiptJson"::jsonb;e:=d->'execution';
 IF NOT w66_v2_exact_json(d,ARRAY['schemaVersion','canonicalPolicyVersion','id','kind','workspaceId','projectId','operationId','attempt','leaseOwner','source','derivative','sourceProbe','derivativeProbe','audioProbes','execution','createdAt'])
 OR d->>'schemaVersion' IS DISTINCT FROM 'output-normalization-receipt/v3' OR d->>'canonicalPolicyVersion' IS DISTINCT FROM 'output-canonical-json/v1'
 OR d->>'id' IS DISTINCT FROM n.id OR d->>'workspaceId' IS DISTINCT FROM n."workspaceId" OR d->>'projectId' IS DISTINCT FROM n."projectId"
 OR d->>'operationId' IS DISTINCT FROM n."operationId" OR d->>'createdAt' IS DISTINCT FROM w66_v2_iso(n."createdAt")
 OR d#>>'{source,artifactId}' IS DISTINCT FROM n."sourceArtifactId" OR d#>>'{source,manifestId}' IS DISTINCT FROM n."sourceManifestId"
 OR d#>>'{source,manifest,manifestHash}' IS DISTINCT FROM n."sourceManifestHash" OR d#>>'{derivative,artifactId}' IS DISTINCT FROM n."derivativeArtifactId"
 OR d#>>'{derivative,manifestId}' IS DISTINCT FROM n."derivativeManifestId" OR d#>>'{derivative,manifest,manifestHash}' IS DISTINCT FROM n."derivativeManifestHash" THEN
  RAISE EXCEPTION 'W66v3 normalization identity/columns differ' USING ERRCODE='23514'; END IF;
 -- Only the attempt of the ingest operation is compared: its other columns (the result document among them) are not read.
 SELECT attempt INTO STRICT operation_attempt FROM public_operations WHERE id=n."operationId" AND "workspaceId"=p_workspace AND "projectId"=p_project AND type='media-ingest';
 IF (d->>'attempt')::integer<1 OR operation_attempt<(d->>'attempt')::integer OR length(d->>'leaseOwner') NOT BETWEEN 1 AND 128
 OR NOT w66_v2_exact_json(e,ARRAY['provider','recipeVersion','binarySha256','argv','spawnObserved','closeObserved','exitCode','sourceSha256Before','sourceSha256After','derivativeSha256','autorotate'])
 OR e->>'recipeVersion' IS DISTINCT FROM 'media-normalization-execution/2026-10-14-v3'
 OR e->'spawnObserved' IS DISTINCT FROM 'true'::jsonb OR e->'closeObserved' IS DISTINCT FROM 'true'::jsonb OR e->'exitCode' IS DISTINCT FROM '0'::jsonb
 OR e->>'binarySha256' !~ '^[a-f0-9]{64}$' OR e->>'sourceSha256Before' IS DISTINCT FROM d#>>'{source,manifest,artifact,sha256}'
 OR e->>'sourceSha256After' IS DISTINCT FROM e->>'sourceSha256Before' OR e->>'derivativeSha256' IS DISTINCT FROM d#>>'{derivative,manifest,artifact,sha256}' THEN
  RAISE EXCEPTION 'W66v3 normalization producer/bytes/terminality differ' USING ERRCODE='23514'; END IF;
 PERFORM w66_assert_artifact_fact_v3(d->'source',p_workspace);PERFORM w66_assert_artifact_fact_v3(d->'derivative',p_workspace);
 PERFORM w66_assert_probe_v3(d->'sourceProbe',d#>'{source,manifest}');PERFORM w66_assert_probe_v3(d->'derivativeProbe',d#>'{derivative,manifest}');
 IF NOT w66_v2_exact_json(d->'audioProbes',ARRAY['source','derivative']) THEN RAISE EXCEPTION 'W66v3 audio observations shape' USING ERRCODE='23514'; END IF;
 FOREACH slot IN ARRAY ARRAY['source','derivative'] LOOP
  audio:=d->'audioProbes'->slot;video:=d->(slot||'Probe');
  IF audio IS DISTINCT FROM 'null'::jsonb THEN
   PERFORM w66_assert_probe_v3(audio,d#>ARRAY[slot,'manifest']);
   IF audio->>'mediaType' IS DISTINCT FROM 'audio' OR audio->'rawJson' IS DISTINCT FROM video->'rawJson'
    OR audio->'rawSha256' IS DISTINCT FROM video->'rawSha256' OR audio->'binarySha256' IS DISTINCT FROM video->'binarySha256' THEN
    RAISE EXCEPTION 'W66v3 audio must bind identical observed probe bytes' USING ERRCODE='23514'; END IF;
  ELSIF EXISTS(SELECT 1 FROM jsonb_array_elements((video->>'rawJson')::jsonb->'streams') AS ss(element) WHERE ss.element->>'codec_type'='audio') THEN
   RAISE EXCEPTION 'W66v3 observed audio authority omitted' USING ERRCODE='23514';
  END IF;
 END LOOP;
 IF d->>'kind'='ffmpeg-video-derivative' THEN
  argv_expected:=jsonb_build_array('-hide_banner','-loglevel','error','-y','-i',e->'argv'->5,'-map','0:v:0','-map','0:a:0?',
   '-vf','scale=w=1280:h=1280:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos',
   '-c:v','libx264','-preset','veryfast','-crf','24','-pix_fmt','yuv420p','-c:a','aac','-b:a','128k','-ar','48000',
   '-movflags','+faststart',e->'argv'->(jsonb_array_length(e->'argv')-1));
  IF e->>'provider' IS DISTINCT FROM 'ffmpeg' OR e->'autorotate' IS DISTINCT FROM 'true'::jsonb OR e->'argv' IS DISTINCT FROM argv_expected
  OR d#>>'{sourceProbe,mediaType}' IS DISTINCT FROM 'video' OR d#>>'{derivativeProbe,mediaType}' IS DISTINCT FROM 'video'
  OR d#>>'{derivative,manifest,recipe,id}' IS DISTINCT FROM 'editing-proxy' OR d#>>'{derivative,manifest,recipe,version}' IS DISTINCT FROM '1.2.0'
  OR d#>>'{derivative,manifest,recipe,parametersHash}' IS DISTINCT FROM '1cfd215bc314d680a97e36d0c55e573e43bef7c35421c49cdf2d2aa19071630d'
  OR n."sourceArtifactId"=n."derivativeArtifactId"
  OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(d#>'{derivative,manifest,sources}') AS lineage(element)
    WHERE lineage.element->>'artifactKey'=d#>>'{source,manifest,artifact,artifactKey}' AND lineage.element->>'sha256'=e->>'sourceSha256Before'
     AND lineage.element->>'role'='source-master' AND lineage.element#>>'{execution,tool,id}'='ffmpeg'
     AND lineage.element#>>'{execution,tool,digest}'=e->>'binarySha256') OR d#>'{derivativeProbe,rotationDegrees}' IS DISTINCT FROM '0'::jsonb THEN
   RAISE EXCEPTION 'W66v3 normalization recipe/lineage/rotation differ' USING ERRCODE='23514'; END IF;
 ELSIF d->>'kind'='ffprobe-original-audio' THEN
  IF e->>'provider' IS DISTINCT FROM 'ffprobe' OR e->'autorotate' IS DISTINCT FROM 'false'::jsonb OR d->'source' IS DISTINCT FROM d->'derivative'
  OR d->'sourceProbe' IS DISTINCT FROM d->'derivativeProbe' OR d#>>'{sourceProbe,mediaType}' IS DISTINCT FROM 'audio'
  OR d#>>'{sourceProbe,binarySha256}' IS DISTINCT FROM e->>'binarySha256' THEN
   RAISE EXCEPTION 'W66v3 original audio observation differs' USING ERRCODE='23514'; END IF;
 ELSE RAISE EXCEPTION 'W66v3 unsupported normalization kind' USING ERRCODE='23514'; END IF;
 IF memo_stamp IS NOT NULL THEN
  IF split_part(memo_seen,E'\n',1)=memo_stamp THEN PERFORM set_config('apollo.w66_normalization_verified',memo_seen||memo_key,true);
  ELSE PERFORM set_config('apollo.w66_normalization_verified',memo_stamp||E'\n'||memo_key,true);END IF;
 END IF;
EXCEPTION WHEN no_data_found OR too_many_rows OR invalid_text_representation OR numeric_value_out_of_range THEN
 RAISE EXCEPTION 'W66v3 normalization factual row/shape missing' USING ERRCODE='23514';
END
$function$;

CREATE OR REPLACE FUNCTION public.w66_assert_editorial_materialization_v1(p_id text, p_project text, p_workspace text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE m output_materializations%ROWTYPE;d jsonb;p jsonb;sp project_snapshots%ROWTYPE;re output_spec_revisions%ROWTYPE;item record;clip_doc jsonb;track_doc jsonb;
 n output_normalization_receipts%ROWTYPE;normalized jsonb;audio_n output_normalization_receipts%ROWTYPE;span double precision;rounded_span bigint;audio_source jsonb;audio_derivative jsonb;expected_audio jsonb;music_track jsonb;analysis music_analyses%ROWTYPE;
 receipt_id text;receipt_doc jsonb;
BEGIN
 SELECT * INTO STRICT m FROM output_materializations WHERE id=p_id AND "projectId"=p_project AND "workspaceId"=p_workspace;
 SELECT * INTO STRICT sp FROM project_snapshots WHERE id=m."planSnapshotId" AND "projectId"=p_project AND "workspaceId"=p_workspace AND "contentHash"=m."planHash" AND kind='edit-plan';
 SELECT * INTO STRICT re FROM output_spec_revisions WHERE id=m."outputSpecRevisionId" AND "variantId"=m."variantId" AND "specHash"=m."specHash" AND "projectId"=p_project AND "workspaceId"=p_workspace;
 d:=m."materializationJson"::jsonb;p:=sp."contentJson"::jsonb;
 PERFORM w66_assert_editorial_binding_v1((m."materializationJson"::json)->'sourceBinding',p_project,p_workspace,
  (SELECT "parentVersionId" FROM project_versions WHERE id=m."resultVersionId" AND "projectId"=p_project AND "workspaceId"=p_workspace),m."resultVersionId");
 IF NOT w66_v2_exact_json(d,ARRAY['schemaVersion','canonicalPolicyVersion','id','workspaceId','projectId','resultVersionId','variantId','outputSpecRevisionId','specHash',
  'planSnapshotId','planHash','fps','durationFrames','videoTracks','clips','audioTracks','music','overlayTracks','subtitleTracks','composition','normalizations','emission','createdAt','sourceBinding'])
 OR d->>'id' IS DISTINCT FROM m.id OR d->>'workspaceId' IS DISTINCT FROM p_workspace OR d->>'projectId' IS DISTINCT FROM p_project
 OR d->>'resultVersionId' IS DISTINCT FROM m."resultVersionId" OR d->>'variantId' IS DISTINCT FROM m."variantId"
 OR d->>'outputSpecRevisionId' IS DISTINCT FROM m."outputSpecRevisionId" OR d->>'specHash' IS DISTINCT FROM m."specHash"
 OR d->>'planSnapshotId' IS DISTINCT FROM sp.id OR d->>'planHash' IS DISTINCT FROM sp."contentHash"
 OR d->>'createdAt' IS DISTINCT FROM w66_v2_iso(m."createdAt") OR p->>'projectVersionId' IS DISTINCT FROM m."resultVersionId"
 OR d->'fps' IS DISTINCT FROM p->'fps' OR d->'durationFrames' IS DISTINCT FROM p->'durationFrames'
 OR d->'audioTracks' IS DISTINCT FROM p->'audioTracks' OR d->'overlayTracks' IS DISTINCT FROM p->'overlayTracks'
 OR d->'subtitleTracks' IS DISTINCT FROM p->'subtitleTracks' OR d->'composition' IS DISTINCT FROM coalesce(p->'composition','null'::jsonb)
 OR d->'emission' IS DISTINCT FROM '{"subtitles":"suppressed-missing-visual-clock-authority","cta":"suppressed-missing-visual-clock-authority"}'::jsonb THEN
  RAISE EXCEPTION 'W66v3 materialization plan/revision/containers differ' USING ERRCODE='23514'; END IF;
 IF d->>'schemaVersion'<>'editorial-derived-materialization/v1' OR jsonb_array_length(d->'normalizations')<>(SELECT count(DISTINCT normalization_entry.element#>>'{document,id}') FROM jsonb_array_elements(d->'normalizations') AS normalization_entry(element)) OR jsonb_array_length(d->'normalizations')<>jsonb_array_length(d#>'{sourceBinding,document,normalizationRefs}') OR EXISTS(SELECT 1 FROM output_materialization_normalizations mn WHERE mn."materializationId"=m.id)
 OR jsonb_array_length(d->'clips')<>(SELECT count(*) FROM jsonb_array_elements(p->'videoTracks') AS pt(element)
   CROSS JOIN LATERAL jsonb_array_elements(pt.element->'clips') AS pc(element)) THEN
  RAISE EXCEPTION 'W66v3 materialization membership differs' USING ERRCODE='23514'; END IF;
 FOR item IN SELECT nx.element FROM jsonb_array_elements(d->'normalizations') AS nx(element) LOOP
  SELECT nr.* INTO STRICT n FROM output_normalization_receipts nr WHERE nr.id=item.element#>>'{document,id}'
   AND nr."projectId"=item.element#>>'{document,projectId}' AND nr."workspaceId"=p_workspace AND EXISTS(
    SELECT 1 FROM jsonb_array_elements(d#>'{sourceBinding,document,normalizationRefs}') AS ref(element)
    WHERE ref.element->>'id'=nr.id AND ref.element->>'projectId'=nr."projectId" AND ref.element->>'receiptHash'=nr."receiptHash");
  -- The receipt is parsed once per row read: the clips below read the same rows again and take the parsed document of the row last read.
  receipt_doc:=n."receiptJson"::jsonb;receipt_id:=n.id;
  IF item.element IS DISTINCT FROM jsonb_build_object('document',receipt_doc,'receiptHash',n."receiptHash") THEN
   RAISE EXCEPTION 'W66v3 materialization normalization seal differs' USING ERRCODE='23514'; END IF;
  -- binding_v1 above already validates every scoped normalizationRef in THIS
  -- invocation. Distinct IDs/count, the ref join and full document+receiptHash
  -- equality above bind this item to the SAME immutable validated row. No
  -- validation result is cached across entries, calls, transactions or updates.
 END LOOP;
 FOR item IN SELECT cx.element FROM jsonb_array_elements(d->'clips') AS cx(element) LOOP
  SELECT pc.element,pt.element INTO STRICT clip_doc,track_doc FROM jsonb_array_elements(p->'videoTracks') AS pt(element)
   CROSS JOIN LATERAL jsonb_array_elements(pt.element->'clips') AS pc(element) WHERE pc.element->>'id'=item.element->>'id';
  IF item.element->>'trackId' IS DISTINCT FROM track_doc->>'id' OR item.element->>'trackKind' IS DISTINCT FROM track_doc->>'kind'
   OR item.element->>'sourceArtifactId' IS DISTINCT FROM clip_doc->>'sourceArtifactId'
   OR item.element->'sourceInFrame' IS DISTINCT FROM clip_doc->'sourceInFrame' OR item.element->'sourceOutFrame' IS DISTINCT FROM clip_doc->'sourceOutFrame'
   OR item.element->'timelineInFrame' IS DISTINCT FROM clip_doc->'timelineInFrame' OR item.element->'timelineOutFrame' IS DISTINCT FROM clip_doc->'timelineOutFrame'
   OR item.element->'rate' IS DISTINCT FROM clip_doc->'rate' OR item.element->'crop' IS DISTINCT FROM coalesce(clip_doc->'crop','null'::jsonb) THEN
    RAISE EXCEPTION 'W66v3 clip/track/rate/crop differs' USING ERRCODE='23514'; END IF;
  IF (clip_doc->>'rate')::double precision NOT BETWEEN .25 AND 4 OR (clip_doc->>'sourceInFrame')::bigint<0
   OR (clip_doc->>'sourceOutFrame')::bigint<=(clip_doc->>'sourceInFrame')::bigint OR (clip_doc->>'timelineInFrame')::bigint<0
   OR (clip_doc->>'timelineOutFrame')::bigint>(p->>'durationFrames')::bigint THEN
    RAISE EXCEPTION 'W66v3 clip range/rate invalid' USING ERRCODE='23514'; END IF;
  span:=((clip_doc->>'sourceOutFrame')::bigint-(clip_doc->>'sourceInFrame')::bigint)::double precision/(clip_doc->>'rate')::double precision;
  rounded_span:=floor(span)::bigint+CASE WHEN span-floor(span)>=.5 THEN 1 ELSE 0 END;
  IF rounded_span IS DISTINCT FROM (clip_doc->>'timelineOutFrame')::bigint-(clip_doc->>'timelineInFrame')::bigint THEN
    RAISE EXCEPTION 'W66v3 shared rate map differs' USING ERRCODE='23514'; END IF;
  SELECT * INTO STRICT n FROM output_normalization_receipts WHERE id=item.element->>'videoNormalizationId' AND "receiptHash"=item.element->>'videoNormalizationHash'
   AND "workspaceId"=p_workspace AND id IN (SELECT nr.element#>>'{document,id}' FROM jsonb_array_elements(d->'normalizations') AS nr(element)) AND "sourceArtifactId"=clip_doc->>'sourceArtifactId';
  IF NOT EXISTS(SELECT 1 FROM project_media_assets l WHERE l."projectId"=p_project AND l."workspaceId"=p_workspace AND l."artifactId"=n."sourceArtifactId"
   AND l.role IN ('source-master','selected-insert')) THEN
    RAISE EXCEPTION 'W66v3 clip source role/range facts differ' USING ERRCODE='23514'; END IF;
  IF receipt_id IS DISTINCT FROM n.id THEN receipt_doc:=n."receiptJson"::jsonb;receipt_id:=n.id;END IF;
  normalized:=receipt_doc;
  IF NOT w66_v2_exact_json(item.element,ARRAY['id','trackId','trackKind','sourceArtifactId','sourceInFrame','sourceOutFrame','timelineInFrame','timelineOutFrame','rate','crop','videoNormalizationId','videoNormalizationHash','range','renderSource','audio'])
  OR item.element->'range' IS DISTINCT FROM w66_observed_range_v3(normalized->'sourceProbe',normalized->'derivativeProbe',
    (clip_doc->>'sourceInFrame')::bigint,(clip_doc->>'sourceOutFrame')::bigint,(p->>'fps')::double precision)
  OR item.element->'renderSource' IS DISTINCT FROM jsonb_build_object('artifactId',n."derivativeArtifactId",'manifestId',n."derivativeManifestId",'manifestHash',n."derivativeManifestHash",
    'artifactKey',normalized#>>'{derivative,manifest,artifact,artifactKey}','sha256',normalized#>>'{derivative,manifest,artifact,sha256}',
    'byteSize',normalized#>'{derivative,manifest,artifact,byteSize}') THEN
   RAISE EXCEPTION 'W66v3 observed range/derivative consumption binding differs' USING ERRCODE='23514'; END IF;
  SELECT * INTO STRICT audio_n FROM output_normalization_receipts WHERE "sourceArtifactId"=coalesce(clip_doc->>'audioSourceArtifactId',clip_doc->>'sourceArtifactId')
   AND "workspaceId"=p_workspace AND id IN (SELECT nr.element#>>'{document,id}' FROM jsonb_array_elements(d->'normalizations') AS nr(element));
  IF receipt_id IS DISTINCT FROM audio_n.id THEN receipt_doc:=audio_n."receiptJson"::jsonb;receipt_id:=audio_n.id;END IF;
  normalized:=receipt_doc;
  audio_source:=CASE WHEN normalized->>'kind'='ffprobe-original-audio' THEN normalized->'sourceProbe' ELSE normalized#>'{audioProbes,source}' END;
  audio_derivative:=CASE WHEN normalized->>'kind'='ffprobe-original-audio' THEN normalized->'derivativeProbe' ELSE normalized#>'{audioProbes,derivative}' END;
  IF audio_source='null'::jsonb OR audio_derivative='null'::jsonb THEN
   IF clip_doc ? 'audioSourceArtifactId' OR item.element->'audio' IS DISTINCT FROM 'null'::jsonb THEN
    RAISE EXCEPTION 'W66v3 explicit audio authority missing' USING ERRCODE='23514'; END IF;
  ELSE
   expected_audio:=jsonb_build_object('artifactId',audio_n."sourceArtifactId",'sourceInFrame',coalesce(clip_doc->'audioSourceInFrame',clip_doc->'sourceInFrame'),
    'sourceOutFrame',coalesce(clip_doc->'audioSourceOutFrame',clip_doc->'sourceOutFrame'),'normalizationId',audio_n.id,'normalizationHash',audio_n."receiptHash",'renderSource',jsonb_build_object('artifactId',audio_n."derivativeArtifactId",'manifestId',audio_n."derivativeManifestId",'manifestHash',audio_n."derivativeManifestHash",
     'artifactKey',normalized#>>'{derivative,manifest,artifact,artifactKey}','sha256',normalized#>>'{derivative,manifest,artifact,sha256}',
     'byteSize',normalized#>'{derivative,manifest,artifact,byteSize}'),'range',
    w66_observed_range_v3(audio_source,audio_derivative,coalesce(clip_doc->>'audioSourceInFrame',clip_doc->>'sourceInFrame')::bigint,
      coalesce(clip_doc->>'audioSourceOutFrame',clip_doc->>'sourceOutFrame')::bigint,(p->>'fps')::double precision));
   IF item.element->'audio' IS DISTINCT FROM expected_audio OR NOT EXISTS(SELECT 1 FROM project_media_assets l WHERE l."projectId"=p_project AND l."workspaceId"=p_workspace
     AND l."artifactId"=audio_n."sourceArtifactId" AND l.role IN ('source-master','source-audio','selected-insert')) THEN
    RAISE EXCEPTION 'W66v3 primary/secondary audio facts differ' USING ERRCODE='23514'; END IF;
  END IF;
 END LOOP;
 IF jsonb_array_length(d->'music')<>jsonb_array_length(p->'audioTracks') THEN RAISE EXCEPTION 'W66v3 music membership differs' USING ERRCODE='23514'; END IF;
 FOR item IN SELECT mi.element FROM jsonb_array_elements(d->'music') AS mi(element) LOOP
  SELECT mt.element INTO STRICT music_track FROM jsonb_array_elements(p->'audioTracks') AS mt(element) WHERE mt.element->>'id'=item.element->>'trackId';
  SELECT * INTO STRICT audio_n FROM output_normalization_receipts WHERE id=item.element->>'normalizationId' AND "receiptHash"=item.element->>'normalizationHash'
   AND "workspaceId"=p_workspace AND id IN (SELECT nr.element#>>'{document,id}' FROM jsonb_array_elements(d->'normalizations') AS nr(element)) AND "sourceArtifactId"=music_track->>'artifactId';
  SELECT ma.* INTO STRICT analysis FROM music_analyses ma JOIN project_versions av ON av.id=ma."projectVersionId" AND av."workspaceId"=ma."workspaceId"
   WHERE ma.id=music_track->>'analysisId' AND ma."analysisHash"=music_track->>'analysisHash' AND ma."workspaceId"=p_workspace AND av."projectId"=d#>>'{sourceBinding,document,authority,sourceProjectId}';
  IF receipt_id IS DISTINCT FROM audio_n.id THEN receipt_doc:=audio_n."receiptJson"::jsonb;receipt_id:=audio_n.id;END IF;
  normalized:=receipt_doc;
  IF music_track->>'kind' IS DISTINCT FROM 'background-music' OR normalized->>'kind' IS DISTINCT FROM 'ffprobe-original-audio'
  OR analysis."sourceArtifactId" IS DISTINCT FROM audio_n."sourceArtifactId" OR analysis."sourceSha256" IS DISTINCT FROM normalized#>>'{source,manifest,artifact,sha256}'
  OR analysis."sourceByteSize" IS DISTINCT FROM (normalized#>>'{source,manifest,artifact,byteSize}')::bigint OR analysis."rightsSnapshotId" IS DISTINCT FROM music_track->>'rightsSnapshotId'
  OR (music_track->>'gainDb')::double precision NOT BETWEEN -60 AND -12 OR (music_track->>'timelineInFrame')::bigint<>0
  OR music_track->'timelineOutFrame' IS DISTINCT FROM p->'durationFrames' OR (music_track->>'sourceInFrame')::bigint<0
  OR (music_track->>'sourceOutFrame')::bigint-(music_track->>'sourceInFrame')::bigint<(p->>'durationFrames')::bigint
  OR item.element IS DISTINCT FROM jsonb_build_object('trackId',music_track->>'id','artifactId',audio_n."sourceArtifactId",'normalizationId',audio_n.id,
    'normalizationHash',audio_n."receiptHash",'renderSource',jsonb_build_object('artifactId',audio_n."derivativeArtifactId",'manifestId',audio_n."derivativeManifestId",'manifestHash',audio_n."derivativeManifestHash",
     'artifactKey',normalized#>>'{derivative,manifest,artifact,artifactKey}','sha256',normalized#>>'{derivative,manifest,artifact,sha256}',
     'byteSize',normalized#>'{derivative,manifest,artifact,byteSize}'),'range',w66_observed_range_v3(normalized->'sourceProbe',normalized->'derivativeProbe',
      (music_track->>'sourceInFrame')::bigint,(music_track->>'sourceOutFrame')::bigint,(p->>'fps')::double precision)) THEN
   RAISE EXCEPTION 'W66v3 music source/analysis/range binding differs' USING ERRCODE='23514'; END IF;
 END LOOP;
 IF d->'videoTracks' IS DISTINCT FROM (SELECT coalesce(jsonb_agg(jsonb_build_object('id',pt.element->>'id','kind',pt.element->>'kind',
   'clipIds',(SELECT coalesce(jsonb_agg(pc.element->'id' ORDER BY pc.ordinal),'[]'::jsonb) FROM jsonb_array_elements(pt.element->'clips') WITH ORDINALITY AS pc(element,ordinal)))
   ORDER BY pt.ordinal),'[]'::jsonb) FROM jsonb_array_elements(p->'videoTracks') WITH ORDINALITY AS pt(element,ordinal)) THEN
  RAISE EXCEPTION 'W66v3 complete track inventory differs' USING ERRCODE='23514'; END IF;
EXCEPTION WHEN no_data_found OR too_many_rows THEN RAISE EXCEPTION 'W66v3 materialization factual membership missing/ambiguous' USING ERRCODE='23514';
END $function$;

-- 5. `w66_assert_child_command_state_v1` (the State of every child Command: the ingested head of a project, a configuration, a manual edit) cast
--    the 8.5 MB Bundle five times in one condition, the parent State seven times (two of them once per entry, inside a nested subquery) and each
--    entry's materialization three times. Each document is now parsed once into a variable (the way `w66_assert_editorial_state_v1` already holds
--    `ob_bundle` and `source_doc`); every comparison is the same expression on the same value.
CREATE OR REPLACE FUNCTION public.w66_assert_child_command_state_v1(p_state text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE s project_output_states%ROWTYPE;v project_versions%ROWTYPE;b project_versions%ROWTYPE;bs project_output_states%ROWTYPE;
 ob output_operational_bundles%ROWTYPE;d jsonb;o jsonb;pj jsonb;sp project_snapshots%ROWTYPE;bp jsonb;cmd edit_commands%ROWTYPE;entry_record record;
 e project_output_state_entries%ROWTYPE;re output_spec_revisions%ROWTYPE;m output_materializations%ROWTYPE;expected_version jsonb;target_v project_versions%ROWTYPE;
 source_state project_output_states%ROWTYPE;root_state text;project_row projects%ROWTYPE;source_plan jsonb;expected_producer jsonb;metadata jsonb;tr media_transcripts%ROWTYPE;operation_row public_operations%ROWTYPE;detail_row media_ingest_operations%ROWTYPE;manual_payload jsonb;manual_impact jsonb;impact_ranges jsonb;impact_body jsonb;manual_impact_text text;affected_output jsonb;
 replaced text[];adopted_ids text[];adoption record;adopted_receipt output_normalization_receipts%ROWTYPE;adopted_artifact media_artifacts%ROWTYPE;adopted_rights asset_rights_snapshots%ROWTYPE;written_now boolean;pending_parent boolean;derived_parent boolean;
 source_doc jsonb;ob_bundle jsonb;m_doc jsonb;
BEGIN
 SELECT * INTO STRICT s FROM project_output_states WHERE id=p_state AND "schemaVersion"='project-output-state/v3';
 SELECT * INTO STRICT v FROM project_versions WHERE id=s."resultVersionId" AND "workspaceId"=s."workspaceId" AND "projectId"=s."projectId" AND "outputContractVersion"=3;
 SELECT * INTO STRICT b FROM project_versions WHERE id=s."parentVersionId" AND "workspaceId"=s."workspaceId" AND "projectId"=s."projectId" AND "outputContractVersion" IN (2,3);
 SELECT * INTO STRICT bs FROM project_output_states WHERE id=b."outputStateId" AND "resultVersionId"=b.id AND "stateHash"=b."outputStateHash" AND "workspaceId"=b."workspaceId" AND "projectId"=b."projectId";
 SELECT * INTO STRICT ob FROM output_operational_bundles WHERE "versionId"=v.id AND "stateId"=s.id AND "workspaceId"=v."workspaceId" AND "projectId"=v."projectId";
 SELECT * INTO STRICT sp FROM project_snapshots WHERE id=s."editPlanSnapshotId" AND "projectId"=s."projectId" AND "workspaceId"=s."workspaceId" AND kind='edit-plan';
 SELECT * INTO STRICT project_row FROM projects WHERE id=v."projectId" AND "workspaceId"=v."workspaceId" AND "creationContractVersion"=2;
 SELECT rv."outputStateId" INTO STRICT root_state FROM project_versions rv WHERE rv."projectId"=v."projectId" AND rv."workspaceId"=v."workspaceId" AND rv.sequence=1 AND rv."outputContractVersion"=2;
 PERFORM w66_assert_creation_anchor_v3(root_state);
 IF b."outputContractVersion"=2 THEN PERFORM w66_assert_creation_anchor_v3(bs.id);
 ELSIF bs."schemaVersion" IS DISTINCT FROM 'project-output-state/v3' OR bs."stateHash" IS DISTINCT FROM w66_v2_sha(bs."stateJson") OR b."baseHash" IS DISTINCT FROM w66_v2_sha(b."outputBaseHashJson")
  OR b."outputVersionJson"::jsonb->>'outputStateHash' IS DISTINCT FROM bs."stateHash" THEN
  RAISE EXCEPTION 'W66v3 parent immutable local anchor differs' USING ERRCODE='23514';END IF;
 d:=s."stateJson"::jsonb;o:=ob."originJson"::jsonb;pj:=sp."contentJson"::jsonb;source_doc:=bs."stateJson"::jsonb;
 -- A copy that no editorial cut has given target authority: the Creation fork itself, or a State3 whose every entry is still blocked
 -- with the fork reason. Its children only configure it and inherit that posture.
 pending_parent:=(b."outputContractVersion"=2 AND bs.transition='fork-with-content')
  OR (b."outputContractVersion"=3 AND jsonb_array_length(source_doc->'entries')>0 AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(source_doc->'entries') AS pe(element)
   WHERE pe.element->'consumption' IS DISTINCT FROM '{"status":"blocked","reasons":["fork-target-materialization-required"]}'::jsonb));
 -- A cut copy: every entry of the parent carries the editorial binding its cut gave it. Its children keep that authority.
 derived_parent:=b."outputContractVersion"=3 AND jsonb_array_length(source_doc->'entries')>0 AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(source_doc->'entries') AS de(element)
  WHERE de.element#>>'{consumption,status}' IS DISTINCT FROM 'materialized' OR de.element#>>'{consumption,materialization,document,schemaVersion}' IS DISTINCT FROM 'editorial-derived-materialization/v1');
 IF b."outputContractVersion"<>3 AND NOT pending_parent THEN RAISE EXCEPTION 'W66v3 child Command requires an operational State3 parent' USING ERRCODE='23514';END IF;
 SELECT x."contentJson"::jsonb INTO STRICT bp FROM project_snapshots x WHERE x.id=b."editPlanSnapshotId" AND x."projectId"=b."projectId" AND x."workspaceId"=b."workspaceId";
 IF d->>'schemaVersion' IS DISTINCT FROM 'project-output-state/v3' OR d->>'canonicalPolicyVersion' IS DISTINCT FROM s."canonicalPolicyVersion"
 OR d->>'transitionPolicyVersion' IS DISTINCT FROM s."transitionPolicyVersion" OR s."canonicalPolicyVersion"<>'output-canonical-json/v1' OR s."transitionPolicyVersion"<>'project-output-transition/v3'
 OR s.transition IS DISTINCT FROM 'inherit'
 OR NOT w66_v2_exact_json(d,ARRAY['schemaVersion','canonicalPolicyVersion','transitionPolicyVersion','id','workspaceId','projectId','resultVersionId','parentVersionId','parentStateId',
  'parentStateHash','transition','provenance','producer','editPlan','renderablePlan','entries','overlays','invalidations','sourceDependencies','createdAt'])
 OR d->>'id' IS DISTINCT FROM s.id OR d->>'workspaceId' IS DISTINCT FROM s."workspaceId" OR d->>'projectId' IS DISTINCT FROM s."projectId"
 OR d->>'resultVersionId' IS DISTINCT FROM v.id OR d->>'parentVersionId' IS DISTINCT FROM b.id OR d->>'parentStateId' IS DISTINCT FROM bs.id
 OR d->>'parentStateHash' IS DISTINCT FROM bs."stateHash" OR s."parentStateId" IS DISTINCT FROM bs.id OR s."parentStateHash" IS DISTINCT FROM bs."stateHash"
 OR d->>'transition' IS DISTINCT FROM s.transition OR d->>'createdAt' IS DISTINCT FROM w66_v2_iso(s."createdAt")
 OR d->'provenance' IS DISTINCT FROM jsonb_build_object('kind',s."producerKind",'id',s."producerId",'hash',s."provenanceHash")
 OR d->'producer' IS DISTINCT FROM jsonb_build_object('document',s."producerJson"::jsonb,'hash',s."producerHash")
 OR s."producerHash" IS DISTINCT FROM w66_v2_sha(s."producerJson") OR s."stateHash" IS DISTINCT FROM w66_v2_sha(s."stateJson")
 OR sp."contentHash" IS DISTINCT FROM s."editPlanHash" OR sp."contentHash" IS DISTINCT FROM w66_v2_sha(sp."contentJson")
 OR pj->>'projectVersionId' IS DISTINCT FROM v.id OR d#>>'{editPlan,snapshotId}' IS DISTINCT FROM sp.id
 OR d#>>'{editPlan,hash}' IS DISTINCT FROM sp."contentHash" OR d->'renderablePlan' IS DISTINCT FROM 'null'::jsonb
 OR s."renderablePlanSnapshotId" IS NOT NULL OR s."renderablePlanId" IS NOT NULL OR s."creationCommandV2Id" IS NOT NULL
 OR v."parentVersionId" IS DISTINCT FROM b.id OR v.sequence<>b.sequence+1 OR v."outputStateId" IS DISTINCT FROM s.id
 OR v."outputStateHash" IS DISTINCT FROM s."stateHash" OR v."createdAt" IS DISTINCT FROM s."createdAt" THEN
  RAISE EXCEPTION 'W66v3 State/Version/parent/plan reciprocal binding' USING ERRCODE='23514'; END IF;
 PERFORM w66_assert_plan_authority(s."editPlanAuthorityJson",s."editPlanAuthorityHash",'project-edit-plan',sp."contentHash",pj);
 IF d#>'{editPlan,authority}' IS DISTINCT FROM jsonb_build_object('schemaVersion','output-plan-authority/v1','document',s."editPlanAuthorityJson"::jsonb,'hash',s."editPlanAuthorityHash") THEN
  RAISE EXCEPTION 'W66v3 State plan authority envelope differs' USING ERRCODE='23514'; END IF;
 expected_version:=jsonb_build_object('schemaVersion',1,'canonicalPolicyVersion','output-canonical-json/v1','outputContractVersion',3,'id',v.id,'workspaceId',v."workspaceId",
  'projectId',v."projectId",'sequence',v.sequence,'parentVersionId',b.id,'baseHash',v."baseHash",'outputStateId',s.id,'outputStateHash',s."stateHash",
  'createdBy',v."createdBy",'createdAt',w66_v2_iso(v."createdAt"),'snapshotRefs',jsonb_build_object('brief',v."briefSnapshotId",'policies',v."policiesSnapshotId",'editPlan',sp.id)||
   CASE WHEN v."treatmentSnapshotId" IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('treatment',v."treatmentSnapshotId") END||
   CASE WHEN v."storySnapshotId" IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('story',v."storySnapshotId") END)||
   CASE WHEN v."commandId" IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('commandId',v."commandId") END;
 ob_bundle:=ob."bundleJson"::jsonb;
 IF v."outputVersionJson"::jsonb IS DISTINCT FROM expected_version OR v."outputBaseHashJson"::jsonb IS DISTINCT FROM jsonb_build_object(
  'schemaVersion','project-output-bound-version-hash/v3','canonicalPolicyVersion','output-canonical-json/v1','workspaceId',v."workspaceId",'projectId',v."projectId",
  'resultVersionId',v.id,'parentVersionId',b.id,'previousBaseHash',b."baseHash",'producerHash',s."producerHash",'outputStateId',s.id,'outputStateHash',s."stateHash")
 OR v."baseHash" IS DISTINCT FROM w66_v2_sha(v."outputBaseHashJson") OR ob_bundle->>'schemaVersion' IS DISTINCT FROM 'operational-output-version-bundle/v3'
 OR ob_bundle->'version' IS DISTINCT FROM expected_version OR ob_bundle->'state' IS DISTINCT FROM jsonb_build_object('document',d,'stateHash',s."stateHash")
 OR ob_bundle->'origin' IS DISTINCT FROM o OR ob_bundle->>'outputBaseHashJson' IS DISTINCT FROM v."outputBaseHashJson" THEN
  RAISE EXCEPTION 'W66v3 bundle/base hash authority differs' USING ERRCODE='23514'; END IF;
 PERFORM w66_assert_provenance(s."producerKind",s."producerId",s."provenanceHash",s."projectId",s."workspaceId",v.id);
 source_state:=bs;source_plan:=bp;
 IF s."producerKind"<>'edit-command' THEN RAISE EXCEPTION 'W66v3 child Command requires an edit-command producer' USING ERRCODE='23514'; END IF;
 SELECT * INTO STRICT cmd FROM edit_commands WHERE id=s."producerId" AND "projectId"=s."projectId" AND "workspaceId"=s."workspaceId";
 IF ob."producerPayloadJson" IS NULL OR ob."producerPayloadHash" IS NULL OR ob."producerPayloadHash" IS DISTINCT FROM w66_v2_sha(ob."producerPayloadJson")
  OR ob."producerPayloadJson"::jsonb IS DISTINCT FROM cmd."payloadJson"::jsonb OR cmd."baseVersionId" IS DISTINCT FROM b.id OR cmd."baseHash" IS DISTINCT FROM b."baseHash"
  OR cmd."actorId" IS DISTINCT FROM v."createdBy" OR cmd."createdAt" IS DISTINCT FROM v."createdAt" OR v."commandId" IS DISTINCT FROM cmd.id THEN
  RAISE EXCEPTION 'W66v3 Command base/actor/time differs' USING ERRCODE='23514'; END IF;
 -- The origin is the sealed Command itself plus its declared effect; nothing is re-derived from the caller.
 IF NOT w66_v3_exact_keys(o,ARRAY['kind','command','audit','requestFingerprint','replaces','adoptions']) OR o->>'kind' IS DISTINCT FROM 'child-command'
  OR cmd.type NOT IN ('attach-media-library-reference','manual-edit','apply-review-patch','apply-review-patch-batch','run-director','set-project-lut-selection','set-project-color-plan','set-project-subtitle-mode','apply-subtitle-segment-override','apply-variant-reframe-override','replace-source-transcript','direct-multicam-session','set-project-policy-overrides','revise-editorial-request')
  OR o->'command' IS DISTINCT FROM cmd."commandJson"::jsonb||jsonb_build_object('commandHash',cmd."commandHash")
  OR o->>'requestFingerprint' IS DISTINCT FROM cmd."requestFingerprint" OR jsonb_typeof(o->'replaces') IS DISTINCT FROM 'array' OR jsonb_typeof(o->'adoptions') IS DISTINCT FROM 'array'
  OR cmd."outputPayloadJson" IS NOT NULL OR cmd."outputPayloadHash" IS NOT NULL
  OR (cmd.type='manual-edit' AND (cmd."payloadJson"::jsonb->>'action' IS DISTINCT FROM 'apply'
   OR cmd."payloadJson"::jsonb#>>'{operation,kind}' IS NULL OR cmd."payloadJson"::jsonb#>>'{operation,kind}'='select')) THEN
  RAISE EXCEPTION 'W66v3 child Command origin authority differs' USING ERRCODE='23514'; END IF;
 IF cmd."actorType"='api-client' THEN
  IF cmd."actorContextHash" IS NULL OR o#>>'{audit,contextHash}' IS DISTINCT FROM cmd."actorContextHash" OR o#>>'{audit,clientId}' IS DISTINCT FROM cmd."actorId"
   OR o#>>'{audit,workspaceId}' IS DISTINCT FROM cmd."workspaceId" THEN
   RAISE EXCEPTION 'W66v3 child Command external actor audit differs' USING ERRCODE='23514'; END IF;
 ELSIF o->'audit' IS DISTINCT FROM 'null'::jsonb OR cmd."actorContextHash" IS NOT NULL OR cmd."actorCredentialId" IS NOT NULL THEN
  RAISE EXCEPTION 'W66v3 child Command internal actor carries a credential audit' USING ERRCODE='23514'; END IF;
 IF pending_parent AND (cmd.type NOT IN ('set-project-lut-selection','set-project-color-plan','set-project-subtitle-mode','apply-subtitle-segment-override','set-project-policy-overrides')
  OR o->'adoptions' IS DISTINCT FROM '[]'::jsonb) THEN
  RAISE EXCEPTION 'W66v3 a copy without target authority accepts only configuration Commands that adopt nothing' USING ERRCODE='23514';END IF;
 replaced:=ARRAY(SELECT r.kind_name FROM jsonb_array_elements_text(o->'replaces') WITH ORDINALITY AS r(kind_name,item_order) ORDER BY r.item_order);
 IF replaced IS DISTINCT FROM ARRAY(SELECT u.kind_name FROM unnest(replaced) AS u(kind_name) ORDER BY u.kind_name COLLATE "C")
  OR (SELECT count(DISTINCT u.kind_name) FROM unnest(replaced) AS u(kind_name))<>cardinality(replaced)
  OR EXISTS(SELECT 1 FROM unnest(replaced) AS u(kind_name) WHERE u.kind_name <> ALL(CASE cmd.type WHEN 'run-director' THEN ARRAY['brief','story','treatment'] WHEN 'set-project-policy-overrides' THEN ARRAY['policies'] WHEN 'revise-editorial-request' THEN ARRAY['brief'] ELSE ARRAY[]::text[] END)) THEN
  RAISE EXCEPTION 'W66v3 child Command replacement kinds exceed its declared effect' USING ERRCODE='23514'; END IF;
 IF s.transition IS DISTINCT FROM 'inherit' THEN RAISE EXCEPTION 'W66v3 child Command transition differs' USING ERRCODE='23514'; END IF;
 -- Declared plan effect: these types may only re-identify the parent plan.
 IF cmd.type IN ('attach-media-library-reference','set-project-lut-selection','set-project-color-plan','set-project-subtitle-mode','apply-subtitle-segment-override','apply-variant-reframe-override','set-project-policy-overrides','revise-editorial-request') AND pj-ARRAY['id','projectVersionId','createdAt'] IS DISTINCT FROM bp-ARRAY['id','projectVersionId','createdAt'] THEN
  RAISE EXCEPTION 'W66v3 child Command changed a plan it declared unchanged' USING ERRCODE='23514'; END IF;
 adopted_ids:=ARRAY(SELECT a.element->>'receiptId' FROM jsonb_array_elements(o->'adoptions') WITH ORDINALITY AS a(element,item_order) ORDER BY a.item_order);
 IF adopted_ids IS DISTINCT FROM ARRAY(SELECT u.id FROM unnest(adopted_ids) AS u(id) ORDER BY u.id COLLATE "C")
  OR (SELECT count(DISTINCT u.id) FROM unnest(adopted_ids) AS u(id))<>cardinality(adopted_ids)
  OR EXISTS(SELECT 1 FROM jsonb_array_elements(o->'adoptions') AS a(element)
   WHERE NOT coalesce(w66_v3_exact_keys(a.element,ARRAY['receiptId','receiptHash','sourceArtifactId','sourceManifestId','sourceManifestHash','rights']),false)
    OR NOT coalesce(w66_v3_exact_keys(a.element->'rights',ARRAY['snapshotId','snapshotHash','revision']),false)) THEN
  RAISE EXCEPTION 'W66v3 child adoption shape/order differs' USING ERRCODE='23514';END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(d->'entries') AS child_entry(element)
  WHERE child_entry.element#>>'{consumption,status}'='materialized' AND
   EXISTS(SELECT 1 FROM jsonb_array_elements(child_entry.element#>'{consumption,materialization,document,normalizations}') AS child_n(element)
    WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements(source_doc->'entries') AS source_entry(element),
     LATERAL jsonb_array_elements(CASE WHEN source_entry.element#>>'{consumption,status}'='materialized' THEN source_entry.element#>'{consumption,materialization,document,normalizations}' ELSE '[]'::jsonb END) AS source_n(element)
     WHERE source_n.element=child_n.element)
    AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(o->'adoptions') AS a(element)
     WHERE a.element->>'receiptId'=child_n.element#>>'{document,id}' AND a.element->>'receiptHash'=child_n.element->>'receiptHash'
      AND a.element->>'sourceArtifactId'=child_n.element#>>'{document,source,artifactId}' AND a.element->>'sourceManifestId'=child_n.element#>>'{document,source,manifestId}'
      AND a.element->>'sourceManifestHash'=child_n.element#>>'{document,source,manifest,manifestHash}')))
  OR EXISTS(SELECT 1 FROM jsonb_array_elements(o->'adoptions') AS a(element)
   WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements(d->'entries') AS child_entry(element),
     LATERAL jsonb_array_elements(CASE WHEN child_entry.element#>>'{consumption,status}'='materialized' THEN child_entry.element#>'{consumption,materialization,document,normalizations}' ELSE '[]'::jsonb END) AS child_n(element)
     WHERE child_n.element#>>'{document,id}'=a.element->>'receiptId')
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(source_doc->'entries') AS source_entry(element),
     LATERAL jsonb_array_elements(CASE WHEN source_entry.element#>>'{consumption,status}'='materialized' THEN source_entry.element#>'{consumption,materialization,document,normalizations}' ELSE '[]'::jsonb END) AS source_n(element)
     WHERE source_n.element#>>'{document,id}'=a.element->>'receiptId' OR source_n.element#>>'{document,source,artifactId}'=a.element->>'sourceArtifactId')) THEN
  RAISE EXCEPTION 'W66v3 child normalization lineage differs' USING ERRCODE='23514';END IF;
 -- Currency is a property of the write: only the transaction that inserted this Version row requires its adoptions' rights to be current.
 SELECT pv.xmin::text::bigint=(txid_current() % 4294967296) INTO written_now FROM project_versions pv WHERE pv.id=v.id;
 FOR adoption IN SELECT a.element FROM jsonb_array_elements(o->'adoptions') AS a(element) LOOP
  SELECT * INTO STRICT adopted_receipt FROM output_normalization_receipts WHERE id=adoption.element->>'receiptId' AND "receiptHash"=adoption.element->>'receiptHash'
   AND "projectId"=s."projectId" AND "workspaceId"=s."workspaceId" AND "sourceArtifactId"=adoption.element->>'sourceArtifactId'
   AND "sourceManifestId"=adoption.element->>'sourceManifestId' AND "sourceManifestHash"=adoption.element->>'sourceManifestHash';
  PERFORM w66_assert_normalization_v3(adopted_receipt.id,s."projectId",s."workspaceId");
  -- History: the snapshot the adoption names is a persisted, approved revision of that artifact's rights, unexpired when the Version was born.
  SELECT * INTO STRICT adopted_rights FROM asset_rights_snapshots WHERE id=adoption.element#>>'{rights,snapshotId}' AND "artifactId"=adopted_receipt."sourceArtifactId" AND "workspaceId"=s."workspaceId";
  IF adopted_rights."snapshotHash" IS DISTINCT FROM adoption.element#>>'{rights,snapshotHash}' OR adopted_rights.sequence > (adoption.element#>>'{rights,revision}')::integer
   OR adopted_rights.status IS DISTINCT FROM 'approved' OR (adopted_rights."expiresAt" IS NOT NULL AND adopted_rights."expiresAt"<=v."createdAt") THEN
   RAISE EXCEPTION 'W66v3 adopted observation rights differ from the snapshot they name' USING ERRCODE='23514';END IF;
  -- Currency: only the transaction that wrote this Version requires that snapshot to still be current.
  IF written_now THEN
   SELECT * INTO STRICT adopted_artifact FROM media_artifacts WHERE id=adopted_receipt."sourceArtifactId" AND "workspaceId"=s."workspaceId" AND status='available';
   IF adopted_artifact."currentRightsSnapshotId" IS DISTINCT FROM adopted_rights.id OR adopted_artifact."rightsRevision" IS DISTINCT FROM (adoption.element#>>'{rights,revision}')::integer
    OR (adopted_rights."expiresAt" IS NOT NULL AND adopted_rights."expiresAt"<=clock_timestamp()) THEN
    RAISE EXCEPTION 'W66v3 adopted observation rights are not current' USING ERRCODE='23514';END IF;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM project_media_assets l WHERE l."projectId"=s."projectId" AND l."workspaceId"=s."workspaceId" AND l."artifactId"=adopted_receipt."sourceArtifactId") THEN
   RAISE EXCEPTION 'W66v3 adopted observation has no project media association' USING ERRCODE='23514';END IF;
 END LOOP;
 expected_producer:=jsonb_build_object('schemaVersion','output-child-command-producer/v3','canonicalPolicyVersion','output-canonical-json/v1','kind','child-command',
  'commandId',cmd.id,'commandHash',cmd."commandHash",'payloadHash',ob."producerPayloadHash",'target','null'::jsonb,'adoptions',o->'adoptions');
 -- Non-output snapshots are inherited unless the origin declares the kind; a replaced kind is a new snapshot born with the Version.
 IF (NOT 'brief'=ANY(replaced) AND v."briefSnapshotId" IS DISTINCT FROM b."briefSnapshotId")
  OR (NOT 'policies'=ANY(replaced) AND v."policiesSnapshotId" IS DISTINCT FROM b."policiesSnapshotId")
  OR (NOT 'treatment'=ANY(replaced) AND v."treatmentSnapshotId" IS DISTINCT FROM b."treatmentSnapshotId")
  OR (NOT 'story'=ANY(replaced) AND v."storySnapshotId" IS DISTINCT FROM b."storySnapshotId")
  OR ('brief'=ANY(replaced) AND (v."briefSnapshotId" IS NOT DISTINCT FROM b."briefSnapshotId" OR NOT EXISTS(SELECT 1 FROM project_snapshots sx WHERE sx.id=v."briefSnapshotId"
   AND sx.kind='brief' AND sx."projectId"=v."projectId" AND sx."workspaceId"=v."workspaceId" AND sx."createdAt"<=v."createdAt")))
  OR ('policies'=ANY(replaced) AND (v."policiesSnapshotId" IS NOT DISTINCT FROM b."policiesSnapshotId" OR NOT EXISTS(SELECT 1 FROM project_snapshots sx WHERE sx.id=v."policiesSnapshotId"
   AND sx.kind='policies' AND sx."projectId"=v."projectId" AND sx."workspaceId"=v."workspaceId" AND sx."createdAt"<=v."createdAt")))
  OR ('treatment'=ANY(replaced) AND (v."treatmentSnapshotId" IS NULL OR v."treatmentSnapshotId" IS NOT DISTINCT FROM b."treatmentSnapshotId" OR NOT EXISTS(SELECT 1 FROM project_snapshots sx
   WHERE sx.id=v."treatmentSnapshotId" AND sx.kind='treatment' AND sx."projectId"=v."projectId" AND sx."workspaceId"=v."workspaceId" AND sx."createdAt"<=v."createdAt")))
  OR ('story'=ANY(replaced) AND (v."storySnapshotId" IS NULL OR v."storySnapshotId" IS NOT DISTINCT FROM b."storySnapshotId" OR NOT EXISTS(SELECT 1 FROM project_snapshots sx
   WHERE sx.id=v."storySnapshotId" AND sx.kind='story' AND sx."projectId"=v."projectId" AND sx."workspaceId"=v."workspaceId" AND sx."createdAt"<=v."createdAt")))
  OR NOT EXISTS(SELECT 1 FROM project_snapshots sx WHERE sx.id=v."briefSnapshotId" AND sx."projectId"=v."projectId" AND sx."workspaceId"=v."workspaceId" AND sx.kind='brief')
  OR NOT EXISTS(SELECT 1 FROM project_snapshots sx WHERE sx.id=v."policiesSnapshotId" AND sx."projectId"=v."projectId" AND sx."workspaceId"=v."workspaceId" AND sx.kind='policies') THEN
  RAISE EXCEPTION 'W66v3 non-output snapshot effect outside origin' USING ERRCODE='23514';END IF;
 -- Every member retains the exact revision/spec (a child Command revises none); consumption receives
 -- fresh result geometry, never copied acceptance or output identities.
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(source_doc->'entries') AS prior(element)
  WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements(d->'entries') AS next_member(element)
    WHERE next_member.element-ARRAY['consumption'] IS NOT DISTINCT FROM prior.element-ARRAY['consumption']))
 OR EXISTS(SELECT 1 FROM jsonb_array_elements(d->'entries') AS next_member(element)
  WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements(source_doc->'entries') AS prior(element)
    WHERE prior.element-ARRAY['consumption'] IS NOT DISTINCT FROM next_member.element-ARRAY['consumption'])) THEN
  RAISE EXCEPTION 'W66v3 hidden sibling membership/revision change' USING ERRCODE='23514';END IF;
 IF s."producerJson"::jsonb IS DISTINCT FROM expected_producer THEN RAISE EXCEPTION 'W66v3 typed producer differs' USING ERRCODE='23514'; END IF;
 IF d->'overlays' IS DISTINCT FROM source_doc->'overlays' OR d->'invalidations' IS DISTINCT FROM source_doc->'invalidations'
 OR d->'sourceDependencies' IS DISTINCT FROM source_doc->'sourceDependencies' THEN
  RAISE EXCEPTION 'W66v3 hidden overlay/invalidation/source dependency effect' USING ERRCODE='23514'; END IF;
 IF s."consumptionStatus" IS DISTINCT FROM (CASE WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(d->'entries') AS ei(element) WHERE ei.element#>>'{consumption,status}'='materialized') THEN 'materialized' ELSE 'blocked' END)
 OR s."consumptionJson"::jsonb IS DISTINCT FROM jsonb_build_object('schemaVersion','output-consumption/v3','canonicalPolicyVersion',s."canonicalPolicyVersion",'status',s."consumptionStatus") THEN
  RAISE EXCEPTION 'W66v3 persisted consumption discriminant differs' USING ERRCODE='23514';END IF;
 IF jsonb_array_length(d->'entries')=0 OR jsonb_array_length(d->'entries')<>(SELECT count(*) FROM project_output_state_entries pe WHERE pe."stateId"=s.id) THEN
  RAISE EXCEPTION 'W66v3 explicit entry membership required' USING ERRCODE='23514'; END IF;
 FOR entry_record IN SELECT ei.element FROM jsonb_array_elements(d->'entries') AS ei(element) LOOP
  SELECT * INTO STRICT e FROM project_output_state_entries WHERE "stateId"=s.id AND "variantId"=entry_record.element->>'variantId';
  SELECT * INTO STRICT re FROM output_spec_revisions WHERE id=e."outputSpecRevisionId" AND "variantId"=e."variantId" AND "projectId"=v."projectId" AND "workspaceId"=v."workspaceId" AND "specHash"=e."specHash";
  IF e."canonicalPolicyVersion"<>'output-canonical-json/v1' OR re."canonicalPolicyVersion"<>'output-canonical-json/v1'
   OR e."entryJson"::jsonb IS DISTINCT FROM entry_record.element OR e."entryHash" IS DISTINCT FROM w66_v2_sha(e."entryJson")
   OR entry_record.element->>'outputSpecRevisionId' IS DISTINCT FROM re.id OR entry_record.element->>'specHash' IS DISTINCT FROM re."specHash"
   OR entry_record.element->'spec' IS DISTINCT FROM re."specJson"::jsonb OR re."specHash" IS DISTINCT FROM w66_v2_sha(re."specJson") THEN
   RAISE EXCEPTION 'W66v3 entry/revision columns/policy/seals differ' USING ERRCODE='23514'; END IF;
  IF entry_record.element#>>'{consumption,status}'='materialized' THEN
   IF pending_parent THEN RAISE EXCEPTION 'W66v3 a copy without target authority cannot materialize' USING ERRCODE='23514';END IF;
   SELECT * INTO STRICT m FROM output_materializations WHERE id=e."materializationId" AND "materializationHash"=e."geometryProjectionHash"
    AND "resultVersionId"=v.id AND "variantId"=e."variantId" AND "projectId"=v."projectId" AND "workspaceId"=v."workspaceId";
   m_doc:=m."materializationJson"::jsonb;
   IF e."geometryStatus"<>'materialized-v3' OR entry_record.element#>'{consumption,materialization}' IS DISTINCT FROM
    jsonb_build_object('document',m_doc,'materializationHash',m."materializationHash") THEN
    RAISE EXCEPTION 'W66v3 entry materialization binding differs' USING ERRCODE='23514'; END IF;
   -- The authority of a cut copy is carried, never rebound: an editorial-derived entry needs an editorial-derived parent and the
   -- parent's binding unchanged apart from the identity of the Version it is re-issued for (the binding itself is validated by
   -- w66_assert_materialization_v3 below, which routes editorial-derived documents to the editorial guard).
   IF m_doc->>'schemaVersion'='editorial-derived-materialization/v1' THEN
    IF NOT derived_parent THEN RAISE EXCEPTION 'W66v3 an editorial-derived entry needs an editorial-derived parent' USING ERRCODE='23514';END IF;
    IF (m_doc#>'{sourceBinding,document}')-ARRAY['id','parentVersionId','parentStateId','parentStateHash','resultVersionId','createdAt'] IS DISTINCT FROM
     (SELECT pe.element#>'{consumption,materialization,document,sourceBinding,document}' FROM jsonb_array_elements(source_doc->'entries') AS pe(element)
      WHERE pe.element->>'variantId'=e."variantId")-ARRAY['id','parentVersionId','parentStateId','parentStateHash','resultVersionId','createdAt'] THEN
     RAISE EXCEPTION 'W66v3 a child of a cut copy changed its editorial authority' USING ERRCODE='23514';END IF;
   ELSIF derived_parent THEN RAISE EXCEPTION 'W66v3 a child of a cut copy keeps its editorial authority' USING ERRCODE='23514';END IF;
   PERFORM w66_assert_materialization_v3(m.id,v."projectId",v."workspaceId");
  ELSE
   IF e."geometryStatus"<>'blocked-v3' OR e."materializationId" IS NOT NULL OR e."geometryProjectionHash" IS NOT NULL
    OR entry_record.element#>>'{consumption,status}' IS DISTINCT FROM 'blocked'
    OR (CASE WHEN pending_parent THEN entry_record.element#>'{consumption,reasons}' IS DISTINCT FROM '["fork-target-materialization-required"]'::jsonb
     ELSE entry_record.element#>'{consumption,reasons}' IS DISTINCT FROM '["empty-project"]'::jsonb OR (pj->>'durationFrames')::bigint<>0 END)
    THEN RAISE EXCEPTION 'W66v3 blocked consumption differs' USING ERRCODE='23514'; END IF;
  END IF;
 END LOOP;
EXCEPTION WHEN no_data_found OR too_many_rows THEN RAISE EXCEPTION 'W66v3 reciprocal bundle missing/ambiguous at COMMIT' USING ERRCODE='23514';
END $function$;

-- 6. `w66_assert_materialization_v3_historical` (the materialization of an ingested/copied output) parsed the same receipt again for every clip
--    and for the audio of every clip, exactly as 4. did for the editorial one; it takes the same single-slot parsed-receipt reuse.
CREATE OR REPLACE FUNCTION public.w66_assert_materialization_v3_historical(p_id text, p_project text, p_workspace text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE m output_materializations%ROWTYPE;d jsonb;p jsonb;sp project_snapshots%ROWTYPE;re output_spec_revisions%ROWTYPE;item record;clip_doc jsonb;track_doc jsonb;
 n output_normalization_receipts%ROWTYPE;normalized jsonb;audio_n output_normalization_receipts%ROWTYPE;span double precision;rounded_span bigint;audio_source jsonb;audio_derivative jsonb;expected_audio jsonb;music_track jsonb;analysis music_analyses%ROWTYPE;
 receipt_id text;receipt_doc jsonb;
BEGIN
 SELECT * INTO STRICT m FROM output_materializations WHERE id=p_id AND "projectId"=p_project AND "workspaceId"=p_workspace;
 SELECT * INTO STRICT sp FROM project_snapshots WHERE id=m."planSnapshotId" AND "projectId"=p_project AND "workspaceId"=p_workspace AND "contentHash"=m."planHash" AND kind='edit-plan';
 SELECT * INTO STRICT re FROM output_spec_revisions WHERE id=m."outputSpecRevisionId" AND "variantId"=m."variantId" AND "specHash"=m."specHash" AND "projectId"=p_project AND "workspaceId"=p_workspace;
 d:=m."materializationJson"::jsonb;p:=sp."contentJson"::jsonb;
 IF NOT w66_v2_exact_json(d,ARRAY['schemaVersion','canonicalPolicyVersion','id','workspaceId','projectId','resultVersionId','variantId','outputSpecRevisionId','specHash',
  'planSnapshotId','planHash','fps','durationFrames','videoTracks','clips','audioTracks','music','overlayTracks','subtitleTracks','composition','normalizations','emission','createdAt'])
 OR d->>'id' IS DISTINCT FROM m.id OR d->>'workspaceId' IS DISTINCT FROM p_workspace OR d->>'projectId' IS DISTINCT FROM p_project
 OR d->>'resultVersionId' IS DISTINCT FROM m."resultVersionId" OR d->>'variantId' IS DISTINCT FROM m."variantId"
 OR d->>'outputSpecRevisionId' IS DISTINCT FROM m."outputSpecRevisionId" OR d->>'specHash' IS DISTINCT FROM m."specHash"
 OR d->>'planSnapshotId' IS DISTINCT FROM sp.id OR d->>'planHash' IS DISTINCT FROM sp."contentHash"
 OR d->>'createdAt' IS DISTINCT FROM w66_v2_iso(m."createdAt") OR p->>'projectVersionId' IS DISTINCT FROM m."resultVersionId"
 OR d->'fps' IS DISTINCT FROM p->'fps' OR d->'durationFrames' IS DISTINCT FROM p->'durationFrames'
 OR d->'audioTracks' IS DISTINCT FROM p->'audioTracks' OR d->'overlayTracks' IS DISTINCT FROM p->'overlayTracks'
 OR d->'subtitleTracks' IS DISTINCT FROM p->'subtitleTracks' OR d->'composition' IS DISTINCT FROM coalesce(p->'composition','null'::jsonb)
 OR d->'emission' IS DISTINCT FROM '{"subtitles":"suppressed-missing-visual-clock-authority","cta":"suppressed-missing-visual-clock-authority"}'::jsonb THEN
  RAISE EXCEPTION 'W66v3 materialization plan/revision/containers differ' USING ERRCODE='23514'; END IF;
 IF jsonb_array_length(d->'normalizations')<>(SELECT count(*) FROM output_materialization_normalizations mn WHERE mn."materializationId"=m.id)
 OR jsonb_array_length(d->'clips')<>(SELECT count(*) FROM jsonb_array_elements(p->'videoTracks') AS pt(element)
   CROSS JOIN LATERAL jsonb_array_elements(pt.element->'clips') AS pc(element)) THEN
  RAISE EXCEPTION 'W66v3 materialization membership differs' USING ERRCODE='23514'; END IF;
 FOR item IN SELECT nx.element FROM jsonb_array_elements(d->'normalizations') AS nx(element) LOOP
  SELECT nr.* INTO STRICT n FROM output_normalization_receipts nr JOIN output_materialization_normalizations mn ON mn."normalizationId"=nr.id AND mn."normalizationHash"=nr."receiptHash"
   AND mn."projectId"=nr."projectId" AND mn."workspaceId"=nr."workspaceId" WHERE mn."materializationId"=m.id AND nr.id=item.element#>>'{document,id}'
    AND nr."projectId"=p_project AND nr."workspaceId"=p_workspace;
  -- The receipt is parsed once per row read: the clips below read the same rows again and take the parsed document of the row last read.
  receipt_doc:=n."receiptJson"::jsonb;receipt_id:=n.id;
  IF item.element IS DISTINCT FROM jsonb_build_object('document',receipt_doc,'receiptHash',n."receiptHash") THEN
   RAISE EXCEPTION 'W66v3 materialization normalization seal differs' USING ERRCODE='23514'; END IF;
  PERFORM w66_assert_normalization_v3(n.id,p_project,p_workspace);
 END LOOP;
 FOR item IN SELECT cx.element FROM jsonb_array_elements(d->'clips') AS cx(element) LOOP
  SELECT pc.element,pt.element INTO STRICT clip_doc,track_doc FROM jsonb_array_elements(p->'videoTracks') AS pt(element)
   CROSS JOIN LATERAL jsonb_array_elements(pt.element->'clips') AS pc(element) WHERE pc.element->>'id'=item.element->>'id';
  IF item.element->>'trackId' IS DISTINCT FROM track_doc->>'id' OR item.element->>'trackKind' IS DISTINCT FROM track_doc->>'kind'
   OR item.element->>'sourceArtifactId' IS DISTINCT FROM clip_doc->>'sourceArtifactId'
   OR item.element->'sourceInFrame' IS DISTINCT FROM clip_doc->'sourceInFrame' OR item.element->'sourceOutFrame' IS DISTINCT FROM clip_doc->'sourceOutFrame'
   OR item.element->'timelineInFrame' IS DISTINCT FROM clip_doc->'timelineInFrame' OR item.element->'timelineOutFrame' IS DISTINCT FROM clip_doc->'timelineOutFrame'
   OR item.element->'rate' IS DISTINCT FROM clip_doc->'rate' OR item.element->'crop' IS DISTINCT FROM coalesce(clip_doc->'crop','null'::jsonb) THEN
    RAISE EXCEPTION 'W66v3 clip/track/rate/crop differs' USING ERRCODE='23514'; END IF;
  IF (clip_doc->>'rate')::double precision NOT BETWEEN .25 AND 4 OR (clip_doc->>'sourceInFrame')::bigint<0
   OR (clip_doc->>'sourceOutFrame')::bigint<=(clip_doc->>'sourceInFrame')::bigint OR (clip_doc->>'timelineInFrame')::bigint<0
   OR (clip_doc->>'timelineOutFrame')::bigint>(p->>'durationFrames')::bigint THEN
    RAISE EXCEPTION 'W66v3 clip range/rate invalid' USING ERRCODE='23514'; END IF;
  span:=((clip_doc->>'sourceOutFrame')::bigint-(clip_doc->>'sourceInFrame')::bigint)::double precision/(clip_doc->>'rate')::double precision;
  rounded_span:=floor(span)::bigint+CASE WHEN span-floor(span)>=.5 THEN 1 ELSE 0 END;
  IF rounded_span IS DISTINCT FROM (clip_doc->>'timelineOutFrame')::bigint-(clip_doc->>'timelineInFrame')::bigint THEN
    RAISE EXCEPTION 'W66v3 shared rate map differs' USING ERRCODE='23514'; END IF;
  SELECT * INTO STRICT n FROM output_normalization_receipts WHERE id=item.element->>'videoNormalizationId' AND "receiptHash"=item.element->>'videoNormalizationHash'
   AND "workspaceId"=p_workspace AND "projectId"=p_project AND "sourceArtifactId"=clip_doc->>'sourceArtifactId';
  IF NOT EXISTS(SELECT 1 FROM project_media_assets l WHERE l."projectId"=p_project AND l."workspaceId"=p_workspace AND l."artifactId"=n."sourceArtifactId"
   AND l.role IN ('source-master','selected-insert')) THEN
    RAISE EXCEPTION 'W66v3 clip source role/range facts differ' USING ERRCODE='23514'; END IF;
  IF receipt_id IS DISTINCT FROM n.id THEN receipt_doc:=n."receiptJson"::jsonb;receipt_id:=n.id;END IF;
  normalized:=receipt_doc;
  IF NOT w66_v2_exact_json(item.element,ARRAY['id','trackId','trackKind','sourceArtifactId','sourceInFrame','sourceOutFrame','timelineInFrame','timelineOutFrame','rate','crop','videoNormalizationId','videoNormalizationHash','range','renderSource','audio'])
  OR item.element->'range' IS DISTINCT FROM w66_observed_range_v3(normalized->'sourceProbe',normalized->'derivativeProbe',
    (clip_doc->>'sourceInFrame')::bigint,(clip_doc->>'sourceOutFrame')::bigint,(p->>'fps')::double precision)
  OR item.element->'renderSource' IS DISTINCT FROM jsonb_build_object('artifactId',n."derivativeArtifactId",'manifestId',n."derivativeManifestId",'manifestHash',n."derivativeManifestHash",
    'artifactKey',normalized#>>'{derivative,manifest,artifact,artifactKey}','sha256',normalized#>>'{derivative,manifest,artifact,sha256}',
    'byteSize',normalized#>'{derivative,manifest,artifact,byteSize}') THEN
   RAISE EXCEPTION 'W66v3 observed range/derivative consumption binding differs' USING ERRCODE='23514'; END IF;
  SELECT * INTO STRICT audio_n FROM output_normalization_receipts WHERE "sourceArtifactId"=coalesce(clip_doc->>'audioSourceArtifactId',clip_doc->>'sourceArtifactId')
   AND "projectId"=p_project AND "workspaceId"=p_workspace AND id IN (SELECT mn."normalizationId" FROM output_materialization_normalizations mn WHERE mn."materializationId"=m.id);
  IF receipt_id IS DISTINCT FROM audio_n.id THEN receipt_doc:=audio_n."receiptJson"::jsonb;receipt_id:=audio_n.id;END IF;
  normalized:=receipt_doc;
  audio_source:=CASE WHEN normalized->>'kind'='ffprobe-original-audio' THEN normalized->'sourceProbe' ELSE normalized#>'{audioProbes,source}' END;
  audio_derivative:=CASE WHEN normalized->>'kind'='ffprobe-original-audio' THEN normalized->'derivativeProbe' ELSE normalized#>'{audioProbes,derivative}' END;
  IF audio_source='null'::jsonb OR audio_derivative='null'::jsonb THEN
   IF clip_doc ? 'audioSourceArtifactId' OR item.element->'audio' IS DISTINCT FROM 'null'::jsonb THEN
    RAISE EXCEPTION 'W66v3 explicit audio authority missing' USING ERRCODE='23514'; END IF;
  ELSE
   expected_audio:=jsonb_build_object('artifactId',audio_n."sourceArtifactId",'sourceInFrame',coalesce(clip_doc->'audioSourceInFrame',clip_doc->'sourceInFrame'),
    'sourceOutFrame',coalesce(clip_doc->'audioSourceOutFrame',clip_doc->'sourceOutFrame'),'normalizationId',audio_n.id,'normalizationHash',audio_n."receiptHash",'renderSource',jsonb_build_object('artifactId',audio_n."derivativeArtifactId",'manifestId',audio_n."derivativeManifestId",'manifestHash',audio_n."derivativeManifestHash",
     'artifactKey',normalized#>>'{derivative,manifest,artifact,artifactKey}','sha256',normalized#>>'{derivative,manifest,artifact,sha256}',
     'byteSize',normalized#>'{derivative,manifest,artifact,byteSize}'),'range',
    w66_observed_range_v3(audio_source,audio_derivative,coalesce(clip_doc->>'audioSourceInFrame',clip_doc->>'sourceInFrame')::bigint,
      coalesce(clip_doc->>'audioSourceOutFrame',clip_doc->>'sourceOutFrame')::bigint,(p->>'fps')::double precision));
   IF item.element->'audio' IS DISTINCT FROM expected_audio OR NOT EXISTS(SELECT 1 FROM project_media_assets l WHERE l."projectId"=p_project AND l."workspaceId"=p_workspace
     AND l."artifactId"=audio_n."sourceArtifactId" AND l.role IN ('source-master','source-audio','selected-insert')) THEN
    RAISE EXCEPTION 'W66v3 primary/secondary audio facts differ' USING ERRCODE='23514'; END IF;
  END IF;
 END LOOP;
 IF jsonb_array_length(d->'music')<>jsonb_array_length(p->'audioTracks') THEN RAISE EXCEPTION 'W66v3 music membership differs' USING ERRCODE='23514'; END IF;
 FOR item IN SELECT mi.element FROM jsonb_array_elements(d->'music') AS mi(element) LOOP
  SELECT mt.element INTO STRICT music_track FROM jsonb_array_elements(p->'audioTracks') AS mt(element) WHERE mt.element->>'id'=item.element->>'trackId';
  SELECT * INTO STRICT audio_n FROM output_normalization_receipts WHERE id=item.element->>'normalizationId' AND "receiptHash"=item.element->>'normalizationHash'
   AND "workspaceId"=p_workspace AND "projectId"=p_project AND "sourceArtifactId"=music_track->>'artifactId';
  SELECT ma.* INTO STRICT analysis FROM music_analyses ma JOIN project_versions av ON av.id=ma."projectVersionId" AND av."workspaceId"=ma."workspaceId"
   WHERE ma.id=music_track->>'analysisId' AND ma."analysisHash"=music_track->>'analysisHash' AND ma."workspaceId"=p_workspace AND av."projectId"=p_project;
  IF receipt_id IS DISTINCT FROM audio_n.id THEN receipt_doc:=audio_n."receiptJson"::jsonb;receipt_id:=audio_n.id;END IF;
  normalized:=receipt_doc;
  IF music_track->>'kind' IS DISTINCT FROM 'background-music' OR normalized->>'kind' IS DISTINCT FROM 'ffprobe-original-audio'
  OR analysis."sourceArtifactId" IS DISTINCT FROM audio_n."sourceArtifactId" OR analysis."sourceSha256" IS DISTINCT FROM normalized#>>'{source,manifest,artifact,sha256}'
  OR analysis."sourceByteSize" IS DISTINCT FROM (normalized#>>'{source,manifest,artifact,byteSize}')::bigint OR analysis."rightsSnapshotId" IS DISTINCT FROM music_track->>'rightsSnapshotId'
  OR (music_track->>'gainDb')::double precision NOT BETWEEN -60 AND -12 OR (music_track->>'timelineInFrame')::bigint<>0
  OR music_track->'timelineOutFrame' IS DISTINCT FROM p->'durationFrames' OR (music_track->>'sourceInFrame')::bigint<0
  OR (music_track->>'sourceOutFrame')::bigint-(music_track->>'sourceInFrame')::bigint<(p->>'durationFrames')::bigint
  OR item.element IS DISTINCT FROM jsonb_build_object('trackId',music_track->>'id','artifactId',audio_n."sourceArtifactId",'normalizationId',audio_n.id,
    'normalizationHash',audio_n."receiptHash",'renderSource',jsonb_build_object('artifactId',audio_n."derivativeArtifactId",'manifestId',audio_n."derivativeManifestId",'manifestHash',audio_n."derivativeManifestHash",
     'artifactKey',normalized#>>'{derivative,manifest,artifact,artifactKey}','sha256',normalized#>>'{derivative,manifest,artifact,sha256}',
     'byteSize',normalized#>'{derivative,manifest,artifact,byteSize}'),'range',w66_observed_range_v3(normalized->'sourceProbe',normalized->'derivativeProbe',
      (music_track->>'sourceInFrame')::bigint,(music_track->>'sourceOutFrame')::bigint,(p->>'fps')::double precision)) THEN
   RAISE EXCEPTION 'W66v3 music source/analysis/range binding differs' USING ERRCODE='23514'; END IF;
 END LOOP;
 IF d->'videoTracks' IS DISTINCT FROM (SELECT coalesce(jsonb_agg(jsonb_build_object('id',pt.element->>'id','kind',pt.element->>'kind',
   'clipIds',(SELECT coalesce(jsonb_agg(pc.element->'id' ORDER BY pc.ordinal),'[]'::jsonb) FROM jsonb_array_elements(pt.element->'clips') WITH ORDINALITY AS pc(element,ordinal)))
   ORDER BY pt.ordinal),'[]'::jsonb) FROM jsonb_array_elements(p->'videoTracks') WITH ORDINALITY AS pt(element,ordinal)) THEN
  RAISE EXCEPTION 'W66v3 complete track inventory differs' USING ERRCODE='23514'; END IF;
EXCEPTION WHEN no_data_found OR too_many_rows THEN RAISE EXCEPTION 'W66v3 materialization factual membership missing/ambiguous' USING ERRCODE='23514';
END $function$;
