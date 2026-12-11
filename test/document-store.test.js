import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { backupProject, checkBackup } from "../src/project-backup.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { validateBatch } from "../src/project-validation.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCli = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));

function temporaryProject(t, prefix = "pm-documents-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "project 中文");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const info = ProjectStore.initialize(project, {
    name: "Synthetic documents",
    objective: "Exercise E-DOCUMENTS-TABLE",
  });
  return { root, project, info, dbPath: projectDatabasePath(project) };
}

function batch(expectedRevision, changes) {
  return {
    expectedRevision,
    actor: "document-test",
    reason: "exercise document extension",
    changes,
  };
}

function sha(value) {
  return createHash("sha256").update(value).digest("hex");
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function documentTables(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'pm_project_document%' ORDER BY name")
      .all()
      .map(({ name }) => name);
  } finally {
    db.close();
  }
}

function runCli(args) {
  return spawnSync(process.execPath, [projectCli, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 20_000,
  });
}

function cliJson(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim().split("\n").length, 1);
  return JSON.parse(result.stdout);
}

test("document reads are empty and lazy before the first write", (t) => {
  const { project, info, dbPath } = temporaryProject(t);
  const store = new ProjectStore(project);
  try {
    assert.deepEqual(store.listDocuments(), {
      projectId: info.id,
      revision: 1,
      items: [],
    });
    assert.throws(() => store.readDocument("DOC-1"), expectCode("NOT_FOUND"));
    assert.deepEqual(documentTables(dbPath), []);
  } finally {
    store.close();
  }

  assert.deepEqual(cliJson(runCli(["docs", "--project", project])), {
    projectId: info.id,
    revision: 1,
    items: [],
  });
  assert.deepEqual(documentTables(dbPath), []);
});

test("text and file documents share one revision and expose the contracted projections", (t) => {
  const { project, info } = temporaryProject(t);
  const store = new ProjectStore(project);
  try {
    const body = "正文🙂\n";
    const fileHash = sha("artifact-v1");
    assert.deepEqual(
      store.apply(
        batch(1, [
          {
            op: "input.add",
            id: "U-DOC",
            kind: "user",
            text: "Attach documents",
            source: "synthetic test",
          },
          { op: "node.add", id: "NODE-1", title: "Document node" },
          {
            op: "doc.add",
            id: "DOC-TEXT",
            kind: "note",
            title: "  Note title  ",
            body,
            nodeId: "NODE-1",
            inputId: "U-DOC",
          },
          {
            op: "doc.add",
            id: "0-file",
            kind: "file",
            title: "Artifact",
            path: "artifacts/output.bin",
            sha256: fileHash,
            bytes: 11,
          },
        ]),
      ),
      { revision: 2, applied: 4 },
    );

    assert.deepEqual(store.listDocuments(), {
      projectId: info.id,
      revision: 2,
      items: [
        {
          id: "0-file",
          kind: "file",
          title: "Artifact",
          path: "artifacts/output.bin",
          sha256: fileHash,
          bytes: 11,
          nodeId: null,
          inputId: null,
          createdRevision: 2,
          updatedRevision: 2,
        },
        {
          id: "DOC-TEXT",
          kind: "note",
          title: "Note title",
          path: null,
          sha256: sha(body),
          bytes: Buffer.byteLength(body),
          nodeId: "NODE-1",
          inputId: "U-DOC",
          createdRevision: 2,
          updatedRevision: 2,
        },
      ],
    });
    assert.deepEqual(store.listDocuments({ kind: "note", nodeId: "NODE-1" }).items.map(({ id }) => id), ["DOC-TEXT"]);
    assert.deepEqual(store.readDocument("DOC-TEXT").document, {
      ...store.listDocuments({ kind: "note" }).items[0],
      body,
    });
  } finally {
    store.close();
  }
});

test("updates enforce kind rules, recalculate text metadata, clear references, and preserve created revision", (t) => {
  const { project } = temporaryProject(t);
  const store = new ProjectStore(project);
  try {
    store.apply(batch(1, [
      { op: "input.add", id: "U-1", kind: "user", text: "source", source: "test" },
      { op: "node.add", id: "N-1", title: "Node" },
      { op: "doc.add", id: "TEXT", kind: "report", title: "Text", body: "one", nodeId: "N-1", inputId: "U-1" },
      { op: "doc.add", id: "FILE", kind: "file", title: "File", path: "file.bin", sha256: sha("one"), bytes: 3 },
    ]));

    store.apply(batch(2, [
      { op: "doc.update", id: "TEXT", patch: { title: " Updated ", body: "two🙂", nodeId: null, inputId: null } },
      { op: "doc.update", id: "FILE", patch: { sha256: sha("two"), bytes: 3 } },
    ]));
    const text = store.readDocument("TEXT").document;
    assert.equal(text.title, "Updated");
    assert.equal(text.body, "two🙂");
    assert.equal(text.sha256, sha("two🙂"));
    assert.equal(text.bytes, Buffer.byteLength("two🙂"));
    assert.equal(text.nodeId, null);
    assert.equal(text.inputId, null);
    assert.equal(text.createdRevision, 2);
    assert.equal(text.updatedRevision, 3);
    assert.equal(store.readDocument("FILE").document.updatedRevision, 3);

    assert.throws(
      () => store.apply(batch(3, [{ op: "doc.update", id: "FILE", patch: { body: "forbidden" } }])),
      expectCode("INVALID_ARGUMENT"),
    );
    assert.throws(
      () => store.apply(batch(3, [{ op: "doc.update", id: "TEXT", patch: { sha256: sha("x"), bytes: 1 } }])),
      expectCode("INVALID_ARGUMENT"),
    );
    assert.equal(store.info().revision, 3);
  } finally {
    store.close();
  }
});

test("validation rejects wrong fields, types, limits, and empty patches before any table is created", (t) => {
  const { project, dbPath } = temporaryProject(t);
  const invalidChanges = [
    { op: "doc.add", id: "DOC", kind: "note", title: "T", path: "x" },
    { op: "doc.add", id: "DOC", kind: "note", title: "T", sha256: sha(""), bytes: 0 },
    { op: "doc.add", id: "DOC", kind: "file", title: "T", body: "", path: "x", sha256: sha(""), bytes: 0 },
    { op: "doc.add", id: "DOC", kind: "file", title: "T", path: "../x", sha256: sha(""), bytes: 0 },
    { op: "doc.add", id: "-bad", kind: "note", title: "T" },
    { op: "doc.add", id: "DOC", kind: "note", title: " ".repeat(2) },
    { op: "doc.add", id: "DOC", kind: "note", title: "T", body: "x".repeat(1_000_001) },
    { op: "doc.update", id: "DOC", patch: {} },
    { op: "doc.update", id: "DOC", patch: { sha256: sha("x") } },
    { op: "doc.remove", id: "DOC", extra: true },
  ];
  for (const change of invalidChanges) {
    assert.throws(() => validateBatch(batch(1, [change])), expectCode("INVALID_ARGUMENT"));
  }

  const store = new ProjectStore(project);
  try {
    assert.throws(
      () => store.apply(batch(1, [
        { op: "doc.add", id: "DOC", kind: "note", title: "Valid" },
        { op: "node.add", id: "N", title: "Node" },
        { op: "node.add", id: "N", title: "Duplicate" },
      ])),
      expectCode("CONFLICT"),
    );
    assert.equal(store.info().revision, 1);
    assert.deepEqual(documentTables(dbPath), []);
  } finally {
    store.close();
  }
});

test("duplicate IDs and file paths conflict; missing documents and references are not found", (t) => {
  const { project } = temporaryProject(t);
  const store = new ProjectStore(project);
  try {
    store.apply(batch(1, [
      { op: "doc.add", id: "D1", kind: "file", title: "One", path: "same.bin", sha256: sha("1"), bytes: 1 },
    ]));
    for (const change of [
      { op: "doc.add", id: "D1", kind: "note", title: "duplicate" },
      { op: "doc.add", id: "D2", kind: "file", title: "Two", path: "same.bin", sha256: sha("2"), bytes: 1 },
    ]) {
      assert.throws(() => store.apply(batch(2, [change])), expectCode("CONFLICT"));
      assert.equal(store.info().revision, 2);
    }
    for (const change of [
      { op: "doc.add", id: "D3", kind: "note", title: "Missing node", nodeId: "N-NO" },
      { op: "doc.update", id: "NO", patch: { title: "Missing" } },
      { op: "doc.remove", id: "NO" },
    ]) {
      assert.throws(() => store.apply(batch(2, [change])), expectCode("NOT_FOUND"));
    }
    store.apply(batch(2, [{ op: "doc.remove", id: "D1" }]));
    assert.deepEqual(store.listDocuments().items, []);
  } finally {
    store.close();
  }
});

test("CLI docs, doc, and doc-check return one-line JSON and classify changed, missing, and outside-root files", (t) => {
  const { root, project } = temporaryProject(t);
  mkdirSync(join(project, "files"));
  writeFileSync(join(project, "files", "ok.txt"), "ok");
  writeFileSync(join(project, "files", "changed.txt"), "actual");
  const outside = join(root, "outside.txt");
  writeFileSync(outside, "outside");
  symlinkSync(outside, join(project, "files", "outside-link.txt"));

  const store = new ProjectStore(project);
  try {
    store.apply(batch(1, [
      { op: "doc.add", id: "A", kind: "file", title: "OK", path: "files/ok.txt", sha256: sha("ok"), bytes: 2 },
      { op: "doc.add", id: "B", kind: "file", title: "Changed", path: "files/changed.txt", sha256: sha("expected"), bytes: 8 },
      { op: "doc.add", id: "C", kind: "file", title: "Missing", path: "files/missing.txt", sha256: sha("missing"), bytes: 7 },
      { op: "doc.add", id: "D", kind: "file", title: "Outside", path: "files/outside-link.txt", sha256: sha("outside"), bytes: 7 },
      { op: "doc.add", id: "E", kind: "note", title: "Body", body: "hidden" },
    ]));
  } finally {
    store.close();
  }

  const listed = cliJson(runCli(["docs", "--project", project, "--kind", "file"]));
  assert.deepEqual(listed.items.map(({ id }) => id), ["A", "B", "C", "D"]);
  assert.equal(Object.hasOwn(listed.items[0], "body"), false);
  const read = cliJson(runCli(["doc", "--project", project, "--id", "E"]));
  assert.equal(read.document.body, "hidden");
  const checked = cliJson(runCli(["doc-check", "--project", project]));
  assert.equal(checked.ok, false);
  assert.deepEqual(checked.changed, [
    { id: "B", path: "files/changed.txt", expected: sha("expected"), actual: sha("actual") },
  ]);
  assert.deepEqual(checked.missing, [
    { id: "C", path: "files/missing.txt" },
    { id: "D", path: "files/outside-link.txt" },
  ]);
});

test("document schema is checked on open and by backup inspection", (t) => {
  const { project, root, dbPath } = temporaryProject(t);
  const store = new ProjectStore(project);
  store.apply(batch(1, [
    { op: "doc.add", id: "DOC", kind: "note", title: "Document", body: "body" },
  ]));
  store.close();

  const out = join(root, "backup.sqlite");
  const backup = backupProject(project, { out });
  assert.equal(checkBackup(backup.out).revision, 2);

  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE pm_project_documents SET sha256 = ? WHERE id = 'DOC'").run("0".repeat(64));
  } finally {
    db.close();
  }
  assert.throws(() => new ProjectStore(project), expectCode("INVALID_STATE"));

  const backupDb = new DatabaseSync(out);
  try {
    backupDb.prepare("UPDATE pm_project_documents SET bytes = bytes + 1 WHERE id = 'DOC'").run();
  } finally {
    backupDb.close();
  }
  assert.throws(() => checkBackup(out), expectCode("INVALID_BACKUP"));
});

test("document batch validation is idempotent so CLI and store can both validate", () => {
  const changes = [
    { op: "doc.add", id: "t", kind: "note", title: "T", body: "x" },
    { op: "doc.add", id: "f", kind: "file", title: "F", path: "a.txt", sha256: "0".repeat(64), bytes: 1 },
    { op: "doc.update", id: "t", patch: { body: "y" } },
  ];
  const once = validateBatch(batch(1, changes));
  assert.deepEqual(validateBatch(once), once);
});
