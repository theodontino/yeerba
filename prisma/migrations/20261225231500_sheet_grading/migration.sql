-- CreateTable
CREATE TABLE "SheetBatch" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "code" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "paperId" TEXT NOT NULL,
    "classId" TEXT NOT NULL,
    "sessionId" TEXT,
    "rosterJson" TEXT NOT NULL,
    "layoutJson" TEXT NOT NULL,
    "shared" BOOLEAN NOT NULL DEFAULT false,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SheetBatch_paperId_fkey" FOREIGN KEY ("paperId") REFERENCES "PaperSetRevision" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SheetBatch_classId_fkey" FOREIGN KEY ("classId") REFERENCES "Class" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SheetBatch_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ClassSession" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SheetPage" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "batchId" TEXT NOT NULL,
    "imageHash" TEXT NOT NULL,
    "imageLocator" TEXT NOT NULL,
    "originalLocator" TEXT NOT NULL,
    "filePage" INTEGER NOT NULL,
    "readingJson" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "proposalJson" TEXT,
    "editJson" TEXT,
    "ignored" BOOLEAN NOT NULL DEFAULT false,
    "resultId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SheetPage_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "SheetBatch" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SheetPage_resultId_fkey" FOREIGN KEY ("resultId") REFERENCES "SheetResult" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SheetResult" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "batchId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "marksJson" TEXT NOT NULL,
    "score" REAL NOT NULL,
    "maxScore" REAL NOT NULL,
    "confirmedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SheetResult_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "SheetBatch" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SheetResult_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "Student" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "SheetBatch_code_key" ON "SheetBatch"("code");
CREATE UNIQUE INDEX "SheetBatch_requestKey_key" ON "SheetBatch"("requestKey");
CREATE INDEX "SheetBatch_paperId_classId_idx" ON "SheetBatch"("paperId", "classId");
CREATE INDEX "SheetPage_resultId_idx" ON "SheetPage"("resultId");
CREATE UNIQUE INDEX "SheetPage_batchId_imageHash_key" ON "SheetPage"("batchId", "imageHash");
CREATE INDEX "SheetResult_studentId_confirmedAt_idx" ON "SheetResult"("studentId", "confirmedAt");
CREATE UNIQUE INDEX "SheetResult_batchId_studentId_key" ON "SheetResult"("batchId", "studentId");
