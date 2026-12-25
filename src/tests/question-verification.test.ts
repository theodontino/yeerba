import { scryptSync } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/questions/network/route";
import { prisma } from "@/lib/prisma";
import { readPaperCatalog } from "@/services/paper-catalog-service";

const questionId = "test-verify-question";
const versionId = "test-verify-version";
const secret = "test-verify-synthetic-teacher";
const salt = Buffer.alloc(16, 4);
const teacher = { "x-st-teacher-confirmation": secret };
const images = ["test-verify-figure-a", "test-verify-figure-b"].map(assetId => ({
  assetId, description: "合成图意 " + assetId,
}));
function verify(data: object, headers: HeadersInit = teacher) {
  return POST(new Request("http://localhost/api/questions/network", {
    method: "POST", headers, body: JSON.stringify({
      action: "verify", questionId, versionId, expectedAnnotationIds: [],
      check: "checked_none", prerequisites: [], images: [], ...data,
    }),
  }));
}
beforeEach(async () => {
  vi.stubEnv("STUDENT_TRACK_TEACHER_CONFIRMATION_VERIFIER",
    `scrypt-v1$${salt.toString("hex")}$${scryptSync(secret, salt, 32).toString("hex")}`);
  await prisma.question.create({ data: {
    id: questionId, subject: "chemistry", level: "L2", currentVersionId: versionId,
    versions: { create: { id: versionId, versionNumber: 1, changeKind: "initial_capture",
      stemText: questionId, answerText: "合成答案", createdBy: "teacher" } },
  } });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await prisma.question.deleteMany({ where: { id: questionId } });
  await prisma.questionAsset.deleteMany({ where: { id: { in: images.map(i => i.assetId) } } });
});

it("requires a teacher and rejects stale versions, stale annotations and double submission", async () => {
  expect((await verify({}, {})).status).toBe(403);
  expect((await verify({}, { ...teacher, "x-st-caller-kind": "agent" })).status).toBe(403);
  expect((await verify({ versionId: "test-stale" })).status).toBe(409);
  expect((await verify({ check: "checked_with_prerequisites" })).status).toBe(400);
  expect((await verify({})).status).toBe(200);
  expect((await verify({})).status).toBe(409);
  const rows = await prisma.questionAnnotation.findMany({ where: { questionId } });
  expect(rows).toMatchObject([{ source: "teacher", questionVersionId: versionId, tag: "checked_none" }]);
  expect((await verify({ expectedAnnotationIds: [rows[0].id] })).status).toBe(200);
  expect(await prisma.questionAnnotation.count({ where: { questionId } })).toBe(1);
});

it("binds all actual assets, confirms prior tags, appends tags and retains prior evidence", async () => {
  const prior = await prisma.questionAnnotation.create({ data: {
    questionId, questionVersionId: versionId, dimension: "prerequisite_knowledge",
    tag: "合成先备", source: "ai", targetPart: "1", evidence: "合成证据",
  } });
  const second = await prisma.questionAnnotation.create({ data: {
    questionId, questionVersionId: versionId, dimension: "prerequisite_knowledge",
    tag: prior.tag, source: "teacher", targetPart: "2", evidence: "合成第二问",
  } });
  await prisma.questionAsset.createMany({ data: images.map(({ assetId }) => ({
    id: assetId, sha256: assetId, mimeType: "image/png", assetKind: "diagram_crop",
    relativeLocator: "test-image", sizeBytes: 1,
  })) });
  await prisma.questionVersion.update({ where: { id: versionId },
    data: { diagramAssetIdsJson: JSON.stringify(images.map(i => i.assetId)) } });
  const expectedAnnotationIds = [prior.id, second.id];
  const data = { expectedAnnotationIds, check: "checked_with_prerequisites", prerequisites: ["合成先备", "合成追加"] };
  expect((await verify({ expectedAnnotationIds, images })).status).toBe(409);
  expect((await verify({ ...data, images: images.slice(0, 1) })).status).toBe(409);
  expect((await verify({ ...data, images: [images[0], images[0]] })).status).toBe(409);
  expect((await verify({ ...data, images: [images[0], { ...images[1], assetId: "test-wrong" }] })).status).toBe(409);
  expect((await verify({ ...data, images: [images[0], { ...images[1], description: " " }] })).status).toBe(400);
  expect((await verify({ ...data, images })).status).toBe(200);
  const rows = await prisma.questionAnnotation.findMany({ where: { questionId } });
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: prior.id, isActive: false }),
    expect.objectContaining({ supersedesId: prior.id, tag: prior.tag, source: "teacher", targetPart: "1", evidence: prior.evidence }),
    expect.objectContaining({ id: second.id, targetPart: "2", isActive: true }),
    ...images.map(i => expect.objectContaining({ targetPart: i.assetId, description: i.description, tag: "verified_diagram" })),
  ]));
  const catalog = await readPaperCatalog({ searchText: questionId, coveredPrerequisites: data.prerequisites }, 0);
  expect(catalog.items[0]?.catalog).toMatchObject({ verified: true, usable: true });
});

it("rolls back all changes if the formal gate finds a missing asset", async () => {
  await prisma.questionVersion.update({ where: { id: versionId },
    data: { diagramAssetIdsJson: JSON.stringify(images.map(i => i.assetId)) } });
  expect((await verify({ images })).status).toBe(409);
  expect(await prisma.questionAnnotation.count({ where: { questionId } })).toBe(0);
});
