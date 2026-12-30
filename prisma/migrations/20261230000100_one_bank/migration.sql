-- Raw imports become source receipts. Only QuestionVersion owns editable text.
-- No old question, pinned version, teacher decision or student submission is replaced.
SAVEPOINT one_bank;
ALTER TABLE Question ADD COLUMN reviewState TEXT NOT NULL DEFAULT 'recorded';
CREATE INDEX Question_reviewState_idx ON Question(reviewState);
ALTER TABLE QuestionSourceAppearance ADD COLUMN origin TEXT NOT NULL DEFAULT 'bank';
ALTER TABLE QuestionSourceAppearance ADD COLUMN importId TEXT;
ALTER TABLE QuestionSourceAppearance ADD COLUMN originalJson TEXT NOT NULL DEFAULT '{}';
ALTER TABLE QuestionSourceAppearance ADD COLUMN imagesJson TEXT NOT NULL DEFAULT '[]';
ALTER TABLE QuestionSourceAppearance ADD COLUMN issues TEXT NOT NULL DEFAULT '[]';
ALTER TABLE QuestionSourceAppearance ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE QuestionSourceAppearance ADD COLUMN position INTEGER;
CREATE UNIQUE INDEX QuestionSourceAppearance_importId_key ON QuestionSourceAppearance(importId);

-- Existing imports may already have been collected. Keep their active version,
-- including any teacher edits made after collection. Preserve superseded drafts
-- with the receipt, never use them as the new live text.
UPDATE QuestionSourceAppearance AS a SET
  (origin,importId,originalJson,imagesJson,issues,revision)=(
    SELECT 'import',b.id,CASE WHEN b.draft IS NULL THEN b.originalJson
      ELSE json_set(b.originalJson,'$._archivedDraft',json(b.draft)) END,b.imagesJson,b.issues,b.revision
    FROM BankIntake b WHERE b.questionId=a.questionId AND b.materialId=a.materialId
  )
WHERE a.id IN (SELECT (SELECT x.id FROM QuestionSourceAppearance x
    WHERE x.questionId=i.questionId AND x.materialId=i.materialId
    ORDER BY x.id LIMIT 1) FROM BankIntake i WHERE i.questionId IS NOT NULL);
CREATE TEMP TABLE _receipts AS
  SELECT b.*, 'import-'||b.id AS qid, coalesce(b.draft,b.originalJson) AS content,
    coalesce(nullif(json_extract(b.originalJson,'$.q_num'),''), 'q'||json_extract(b.originalJson,'$.q_seq'),b.id) AS label
  FROM BankIntake b WHERE b.questionId IS NULL;
INSERT INTO Question(id,currentVersionId,reviewState,analysisStatus,createdAt,updatedAt)
  SELECT qid,qid||'-1','unreviewed',
    CASE WHEN trim(coalesce(json_extract(content,'$.answer'),''))<>'' AND trim(coalesce(json_extract(content,'$.analysis'),''))<>''
      THEN 'complete' ELSE 'pending_supplement' END, m.createdAt,m.createdAt
  FROM _receipts r JOIN SourceMaterial m ON r.materialId=m.id;
INSERT INTO QuestionVersion(id,questionId,versionNumber,changeKind,createdBy,stemText,optionsJson,answerText,analysisText,analysisStatus,diagramAssetIdsJson,createdAt)
  SELECT currentVersionId,qid,1,'initial_capture','import',
    coalesce(json_extract(content,'$.stem'),json_extract(originalJson,'$.raw_text'),''),
    coalesce(json_extract(content,'$.options'),json_extract(content,'$.options_json'),'[]'),
    json_extract(content,'$.answer'),json_extract(content,'$.analysis'),analysisStatus,
    (SELECT json_group_array(json_extract(value,'$.id')) FROM json_each(imagesJson) WHERE json_extract(value,'$.id') IS NOT NULL),q.createdAt
  FROM _receipts r JOIN Question q ON q.id=r.qid;
INSERT INTO QuestionSourceAppearance(id,materialId,questionId,locatorFingerprint,questionNo,sectionTitle,createdAt,
    origin,importId,originalJson,imagesJson,issues,revision,position)
  SELECT 'receipt-'||r.id,r.materialId,r.qid,r.fingerprint,r.label,json_extract(r.originalJson,'$.section_title'),q.createdAt,
    'import',r.id,r.originalJson,r.imagesJson,r.issues,r.revision,json_extract(r.originalJson,'$.q_seq')
  FROM _receipts r JOIN Question q ON q.id=r.qid;
-- Fail closed on an orphan or an ambiguous preexisting import.
CREATE TEMP TABLE _audit (ok INTEGER NOT NULL CHECK(ok=1));
-- Stop on unmapped legacy paper references rather than silently discarding their source.
INSERT INTO _audit SELECT NOT EXISTS (SELECT 1 FROM QuestionBasketRevision WHERE instr(selectionJson,'"webRef":')>0);
INSERT INTO _audit SELECT count(*)=(SELECT count(*) FROM BankIntake)
  FROM QuestionSourceAppearance WHERE importId IS NOT NULL;
DROP TABLE _receipts;
DROP TABLE BankIntake;

-- Migrate material questions, but never ingest answer sheets or a second
-- copy of an already captured source. Array positions, not printed numbers,
-- distinguish repeated numbers. Use the existing physical page/paragraph anchors.
-- An old capture may only suppress one unambiguous occurrence. Never
-- silently lose the other entry in a repeated section.
INSERT INTO _audit SELECT NOT EXISTS(
  SELECT 1 FROM SourceMaterial m, json_each(m.pagesJson,'$.questions') j
  JOIN QuestionSourceAppearance a ON a.materialId=m.id AND a.origin='bank'
    AND a.questionNo=json_extract(j.value,'$.questionNo')
  WHERE m.usageScope='private_teaching'
    AND NOT EXISTS(SELECT 1 FROM PaperIntakeBatch p WHERE p.sourceMaterialId=m.id)
  GROUP BY m.id,a.questionNo HAVING count(*)>1
);
CREATE TEMP TABLE _sheet AS
  SELECT m.id AS mid, m.createdAt AS created, j.key AS seq,
         -- A native TEXT read stops at NUL. Keep the exact extraction at
         -- the source and flag unknown glyphs in the human-readable version.
         replace(j.value,'\u0000','\ufffd') AS item,
         CASE WHEN instr(j.value,'\u0000') THEN j.value ELSE '{}' END AS raw,

         CAST(json_extract(j.value,'$.questionNo') AS TEXT) AS no,
         'sheet-'||m.id||'-'||j.key AS qid,
         json_extract(replace(j.value,'\u0000','\ufffd'),'$.sharedStemText') AS common,
         json_extract(m.pagesJson,'$.embeddedImageAssetMap') AS figures
    FROM SourceMaterial m, json_each(m.pagesJson,'$.questions') j
    WHERE m.usageScope='private_teaching'
      AND m.sourceKind IN ('pdf','docx','image','webarchive','chem_qb_import')
      AND NOT EXISTS(SELECT 1 FROM PaperIntakeBatch p WHERE p.sourceMaterialId=m.id)
      AND NOT EXISTS(SELECT 1 FROM QuestionSourceAppearance a WHERE a.materialId=m.id AND a.origin='bank'
            AND a.questionNo=json_extract(j.value,'$.questionNo'));
CREATE UNIQUE INDEX _sheet_at ON _sheet(mid,seq);
CREATE INDEX _sheet_no ON _sheet(mid,no);
UPDATE _sheet SET no='第'||(seq+1)||'处·'||no
  WHERE (mid,no) IN (SELECT mid,no FROM _sheet GROUP BY mid,no HAVING count(*)>1);
CREATE UNIQUE INDEX _sheet_unique ON _sheet(mid,no);
INSERT INTO Question(id,currentVersionId,reviewState,analysisStatus,createdAt,updatedAt)
  SELECT qid,qid||'-1','unreviewed',coalesce(json_extract(item,'$.analysisStatus'),'pending_supplement'),created,created FROM _sheet;
INSERT INTO QuestionVersion(id,questionId,versionNumber,changeKind,createdBy,sharedStemText,stemText,optionsJson,answerText,analysisText,analysisStatus,diagramAssetIdsJson,createdAt)
  SELECT q.currentVersionId,qid,1,'initial_capture','import',common,coalesce(json_extract(item,'$.stemText'),''),
    coalesce(json_extract(item,'$.options'),'[]'),json_extract(item,'$.answerText'),json_extract(item,'$.analysisText'),q.analysisStatus,
    (SELECT json_group_array(DISTINCT f.value) FROM json_each(item,'$.diagramRefs') r JOIN json_each(figures) f ON f.key=r.value),
    created
  FROM _sheet s JOIN Question q ON q.id=s.qid;
INSERT INTO QuestionSourceAppearance(id,materialId,questionId,locatorFingerprint,questionNo,sectionTitle,pageStart,pageEnd,hasCrossPage,
    hasSharedStem,regionsJson,createdAt,origin,imagesJson,position,originalJson,issues)
  SELECT 'origin-'||qid,mid,qid,'sheet:'||no,no,json_extract(item,'$.sectionTitle'),json_extract(item,'$.pageStart'),json_extract(item,'$.pageEnd'),
    coalesce(json_extract(item,'$.hasCrossPage'),0),coalesce(json_extract(item,'$.hasSharedStem'),0),
    coalesce(json_extract(item,'$.regions'),'[]'),created,'sheet',
    (SELECT json_group_array(json_object('ref',f.key,'id',f.value)) FROM json_each(item,'$.diagramRefs') r JOIN json_each(figures) f ON f.key=r.value),seq+1,raw,CASE WHEN raw='{}' THEN '[]' ELSE '["GLYPH_CHECK"]' END
  FROM _sheet;

-- Preserve existing shared blocks. Match only consecutive members marked
-- hasSharedStem with byte-identical shared text in this one original.
-- Never compare printed numbers, infer dependencies or alter the prompts.
CREATE TEMP TABLE _blocks AS
SELECT a.materialId AS mid,v.sharedStemText AS body,min(a.position) AS startAt,max(a.position) AS endAt
FROM QuestionSourceAppearance a JOIN QuestionVersion v ON v.questionId=a.questionId
WHERE a.origin='sheet' AND a.hasSharedStem=1 AND length(trim(v.sharedStemText))>0
GROUP BY a.materialId,v.sharedStemText
HAVING count(*)>1 AND max(a.position)-min(a.position)+1=count(*);
CREATE TEMP TABLE _members AS
SELECT b.mid,b.startAt,b.body,json_group_array(json_object('no',a.questionNo)) AS members
FROM _blocks b JOIN (SELECT materialId,position,questionNo FROM QuestionSourceAppearance
    WHERE origin='sheet' ORDER BY materialId,position) a
ON a.materialId=b.mid AND a.position BETWEEN b.startAt AND b.endAt
GROUP BY b.mid,b.startAt;
UPDATE SourceMaterial AS m SET pagesJson=json_set(pagesJson,'$.groups',json((
  SELECT json_group_array(json_object('id','shared-'||g.startAt,
   'context',json_array(json_object('id','common','text',g.body)),
   'members',json(g.members))) FROM _members g WHERE g.mid=m.id
))) WHERE m.id IN (SELECT mid FROM _members) AND json_type(pagesJson,'$.groups') IS NULL;
DROP TABLE _members;
DROP TABLE _blocks;
-- Leave the raw layout, read receipts, review evidence and ordering with the
-- material. The immutable version reference replaces the five live body fields.
UPDATE SourceMaterial AS m SET pagesJson=json_set(pagesJson,'$.questions',json((
  SELECT json_group_array(json(CASE WHEN s.qid IS NULL THEN j.value ELSE
    json_set(j.value,'$.questionNo',s.no,'$.sharedStemText',NULL,'$.stemText',NULL,
      '$.options',NULL,'$.answerText',NULL,'$.analysisText',NULL,'$.versionRef',s.qid||'-1') END))
    FROM json_each(m.pagesJson,'$.questions') j LEFT JOIN _sheet s ON s.mid=m.id AND s.seq=j.key
))) WHERE id IN (SELECT mid FROM _sheet);
INSERT INTO _audit SELECT count(*)=(SELECT count(*) FROM _sheet)
  FROM SourceMaterial m, json_each(m.pagesJson,'$.questions') j JOIN QuestionVersion v ON v.id=json_extract(j.value,'$.versionRef')
  WHERE m.id IN (SELECT mid FROM _sheet);
DROP TABLE _audit;
DROP TABLE _sheet;
RELEASE one_bank;
