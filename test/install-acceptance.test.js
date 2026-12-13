import assert from "node:assert/strict";
import { assertPosixMode, POSIX_MODES } from "./fs-capabilities.js";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  after,
  test,
} from "node:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const installCliPath = fileURLToPath(
  new URL("../scripts/install.js", import.meta.url),
);
const manifestName = ".pm-skill-install.json";
const allowedRoots = new Set([
  "src",
  "hosts",
  "config",
  "docs",
  "examples",
  "roles",
  "scripts",
  "test",
]);
const allowedFiles = new Set(["README.md", "SKILL.md", "package.json"]);
const globalTemporaryDirectories = [];
let heavyHarness = null;
let heavyRunNumber = 0;

after(() => {
  for (const directory of globalTemporaryDirectories.reverse()) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

function temporaryDirectory(t, prefix = "pm-install-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  if (t === null) {
    globalTemporaryDirectories.push(directory);
  } else {
    t.after(() =>
      rmSync(directory, { recursive: true, force: true, maxRetries: 5 }),
    );
  }
  return directory;
}

function utf8Sort(values) {
  return [...values].sort((left, right) =>
    Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")),
  );
}

function exactKeys(value, expected, label) {
  assert.equal(value !== null && typeof value === "object", true, `${label}: object`);
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected fields`,
  );
}

function isolatedGitEnvironment(home, extra = {}) {
  mkdirSync(home, { recursive: true });
  const globalConfig = join(home, "gitconfig");
  if (!existsSync(globalConfig)) writeFileSync(globalConfig, "");
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  return {
    ...environment,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    LC_ALL: "C",
    LANG: "C",
    ...extra,
  };
}

function runGit(fixture, args, options = {}) {
  const result = spawnSync("git", ["-C", fixture.repo, ...args], {
    env: { ...fixture.gitEnv, ...(options.env ?? {}) },
    encoding: options.binary ? null : "utf8",
    input: options.input,
    timeout: options.timeout ?? 30_000,
    maxBuffer: options.maxBuffer ?? 256 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(
    result.status,
    options.status ?? 0,
    options.binary ? result.stderr?.toString("utf8") : result.stderr,
  );
  return result;
}

function initializeRepository(t, name = "repository") {
  const root = temporaryDirectory(t, "pm-install-repository-");
  const home = join(root, "home");
  const repo = join(root, name);
  mkdirSync(home);
  mkdirSync(repo);
  const fixture = {
    root,
    home,
    repo,
    gitEnv: isolatedGitEnvironment(home),
    commitNumber: 0,
    expected: new Map(),
  };
  runGit(fixture, ["init", "-q"]);
  runGit(fixture, ["config", "user.name", "Synthetic install tester"]);
  runGit(fixture, ["config", "user.email", "install@example.invalid"]);
  runGit(fixture, ["config", "core.autocrlf", "false"]);
  runGit(fixture, ["config", "core.filemode", "true"]);
  runGit(fixture, ["config", "core.quotepath", "false"]);
  return fixture;
}

function writeRepoFile(fixture, path, bytes, mode = null) {
  const target = join(fixture.repo, ...path.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  if (mode !== null) chmodSync(target, mode);
  return target;
}

function removeRepoPath(fixture, path) {
  rmSync(join(fixture.repo, ...path.split("/")), {
    recursive: true,
    force: true,
  });
}

function commitIndex(fixture, message) {
  fixture.commitNumber += 1;
  const second = String(fixture.commitNumber).padStart(2, "0");
  runGit(fixture, ["commit", "-q", "-m", message], {
    env: {
      GIT_AUTHOR_DATE: `2001-01-01T00:00:${second}Z`,
      GIT_COMMITTER_DATE: `2001-01-01T00:00:${second}Z`,
    },
  });
  const commit = runGit(fixture, ["rev-parse", "HEAD"]).stdout.trim();
  assert.match(commit, /^[0-9a-f]{40,64}$/u);
  return commit;
}

function commitAll(fixture, message) {
  runGit(fixture, ["add", "-A"]);
  return commitIndex(fixture, message);
}

function splitNul(buffer) {
  const fields = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0) continue;
    fields.push(buffer.subarray(start, index));
    start = index + 1;
  }
  assert.equal(start, buffer.length, "Git -z output must end in NUL");
  return fields;
}

function gitTree(fixture, commit) {
  const records = splitNul(
    runGit(
      fixture,
      ["ls-tree", "-r", "-l", "-z", "--full-tree", commit],
      { binary: true },
    ).stdout,
  );
  return records.map((record) => {
    const tab = record.indexOf(0x09);
    assert.ok(tab > 0, "Git tree record is missing a path separator");
    const header = record.subarray(0, tab).toString("ascii");
    const match = /^(\d{6}) (blob|commit) ([0-9a-f]{40,64}) +([0-9]+|-)$/u.exec(
      header,
    );
    assert.ok(match, header);
    return {
      mode: match[1],
      type: match[2],
      object: match[3],
      size: match[4] === "-" ? null : Number(match[4]),
      path: record.subarray(tab + 1).toString("utf8"),
    };
  });
}

function readBlobs(fixture, objectIds) {
  if (objectIds.length === 0) return [];
  const output = runGit(fixture, ["cat-file", "--batch"], {
    binary: true,
    input: Buffer.from(`${objectIds.join("\n")}\n`, "ascii"),
    maxBuffer: 512 * 1024 * 1024,
  }).stdout;
  const values = [];
  let offset = 0;
  for (const requested of objectIds) {
    const newline = output.indexOf(0x0a, offset);
    assert.ok(newline > offset, "Git cat-file header is incomplete");
    const header = output.subarray(offset, newline).toString("ascii");
    const match = /^([0-9a-f]{40,64}) blob ([0-9]+)$/u.exec(header);
    assert.ok(match, header);
    assert.equal(match[1], requested);
    const size = Number(match[2]);
    const start = newline + 1;
    const end = start + size;
    assert.equal(output[end], 0x0a, "Git cat-file record terminator");
    values.push(Buffer.from(output.subarray(start, end)));
    offset = end + 1;
  }
  assert.equal(offset, output.length, "Git cat-file emitted trailing bytes");
  return values;
}

function isWhitelisted(path) {
  if (allowedFiles.has(path)) return true;
  const slash = path.indexOf("/");
  return slash > 0 && allowedRoots.has(path.slice(0, slash));
}

function expectedInstallation(fixture, commit) {
  if (fixture.expected.has(commit)) return fixture.expected.get(commit);
  const selected = gitTree(fixture, commit).filter(({ path }) =>
    isWhitelisted(path),
  );
  for (const entry of selected) {
    assert.equal(entry.type, "blob", `${entry.path}: expected a blob fixture`);
    assert.ok(
      ["100644", "100755"].includes(entry.mode),
      `${entry.path}: expected an installable fixture mode`,
    );
  }
  const blobs = readBlobs(
    fixture,
    selected.map(({ object }) => object),
  );
  const files = selected.map((entry, index) => ({
    path: entry.path,
    gitMode: entry.mode,
    permission: entry.mode === "100755" ? 0o755 : 0o644,
    bytes: blobs[index],
    size: blobs[index].byteLength,
    sha256: createHash("sha256").update(blobs[index]).digest("hex"),
  }));
  files.sort((left, right) =>
    Buffer.compare(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")),
  );
  const result = { commit, files };
  fixture.expected.set(commit, result);
  return result;
}

function hashBlob(fixture, bytes) {
  const result = runGit(fixture, ["hash-object", "-w", "--stdin"], {
    binary: true,
    input: Buffer.from(bytes),
  });
  const object = result.stdout.toString("ascii").trim();
  assert.match(object, /^[0-9a-f]{40,64}$/u);
  return object;
}

function syntheticCommit(fixture, base, mutate, message) {
  const index = join(
    fixture.root,
    `synthetic-index-${fixture.commitNumber}-${Math.random().toString(16).slice(2)}`,
  );
  const env = { GIT_INDEX_FILE: index };
  try {
    runGit(fixture, ["read-tree", base], { env });
    mutate({
      remove(path) {
        runGit(fixture, ["update-index", "--force-remove", "--", path], {
          env,
        });
      },
      add(mode, object, path) {
        runGit(
          fixture,
          ["update-index", "--add", "--cacheinfo", `${mode},${object},${path}`],
          { env },
        );
      },
    });
    const tree = runGit(fixture, ["write-tree"], { env }).stdout.trim();
    fixture.commitNumber += 1;
    const second = String(fixture.commitNumber).padStart(2, "0");
    const commit = runGit(
      fixture,
      ["commit-tree", tree, "-p", base, "-m", message],
      {
        env: {
          ...env,
          GIT_AUTHOR_DATE: `2001-01-01T00:01:${second}Z`,
          GIT_COMMITTER_DATE: `2001-01-01T00:01:${second}Z`,
        },
      },
    ).stdout.trim();
    assert.match(commit, /^[0-9a-f]{40,64}$/u);
    return commit;
  } finally {
    rmSync(index, { force: true });
  }
}

function writeRequiredFiles(fixture, label = "A") {
  writeRepoFile(fixture, "SKILL.md", `# Synthetic skill ${label}\n`);
  writeRepoFile(
    fixture,
    "package.json",
    `${JSON.stringify({ name: "synthetic-pm-skill", private: true, type: "module" })}\n`,
  );
  writeRepoFile(
    fixture,
    "src/project-cli.js",
    `#!/usr/bin/env node\nif (process.argv.length === 3 && process.argv[2] === "--help") {\n  process.stdout.write(JSON.stringify({usage:"synthetic project-cli --help"}) + "\\n");\n} else {\n  process.stderr.write(JSON.stringify({error:{code:"INVALID_ARGUMENT",message:"use --help"}}) + "\\n");\n  process.exitCode = 1;\n}\n`,
    0o755,
  );
}

function createVersionRepository(t, name = "versions") {
  const fixture = initializeRepository(t, name);
  writeRequiredFiles(fixture, "old");
  fixture.old = commitAll(fixture, "required files only");

  const files = [
    ["README.md", "synthetic readme\n"],
    ["src/library.js", "export const version = 'A';\n"],
    ["hosts/pi.js", "export const host = 'pi';\n"],
    ["config/runtime.json", "{\"synthetic\":true}\n"],
    ["docs/version.txt", "A\n"],
    ["docs/missing.txt", "remove me during verification\n"],
    ["docs/mode-only.txt", "change only my mode\n"],
    ["docs/Z.txt", "Z\n"],
    ["docs/a.txt", "a\n"],
    ["docs/é.txt", "accent\n"],
    ["docs/\uE000.txt", "private-use\n"],
    ["docs/😀.txt", "emoji\n"],
    ["examples/example.js", "export default 1;\n"],
    ["scripts/tool.js", "#!/usr/bin/env node\nprocess.stdout.write('tool\\n');\n"],
    ["test/example.test.js", "export const fixture = true;\n"],
    [".pm/project.sqlite", "MUST-NOT-INSTALL\n"],
    [".pi/settings.json", "MUST-NOT-INSTALL\n"],
    ["AGENTS.md", "MUST-NOT-INSTALL\n"],
    ["outside.txt", "MUST-NOT-INSTALL\n"],
    [".gitignore", ".pm/\n"],
  ];
  for (const [path, bytes] of files) writeRepoFile(fixture, path, bytes);
  chmodSync(join(fixture.repo, "scripts", "tool.js"), 0o755);
  if (process.platform !== "win32") {
    symlinkSync("README.md", join(fixture.repo, "outside-link"));
  }
  runGit(fixture, ["add", "-f", "--", ".pm/project.sqlite", ".pi/settings.json"]);
  fixture.a = commitAll(fixture, "version A with whitelist and exclusions");

  writeRepoFile(fixture, "docs/version.txt", "B\n");
  writeRepoFile(fixture, "src/library.js", "export const version = 'B';\n");
  fixture.b = commitAll(fixture, "version B");

  writeRepoFile(fixture, "docs/version.txt", "C\n");
  writeRepoFile(fixture, "src/library.js", "export const version = 'C';\n");
  fixture.c = commitAll(fixture, "version C");

  const oldPaths = expectedInstallation(fixture, fixture.old).files.map(
    ({ path }) => path,
  );
  assert.deepEqual(oldPaths, ["SKILL.md", "package.json", "src/project-cli.js"]);
  const treeA = gitTree(fixture, fixture.a);
  assert.ok(treeA.some(({ path }) => path === ".pm/project.sqlite"));
  assert.ok(treeA.some(({ path }) => path === ".pi/settings.json"));
  assert.ok(treeA.some(({ path }) => path === "AGENTS.md"));
  if (process.platform !== "win32") {
    assert.ok(
      treeA.some(
        ({ path, mode }) => path === "outside-link" && mode === "120000",
      ),
    );
  }
  return fixture;
}

function createRawGitRepository(t) {
  const fixture = initializeRepository(t, "raw-git-semantics");
  writeRequiredFiles(fixture, "raw");
  writeRepoFile(
    fixture,
    ".gitattributes",
    [
      "docs/eol.txt text eol=crlf",
      "docs/crlf.txt -text",
      "docs/subst.txt export-subst",
      "docs/archive-ignored.txt export-ignore",
      "docs/filter.txt filter=hostile",
      "",
    ].join("\n"),
  );
  const eolBlob = Buffer.from("first\nsecond\n", "ascii");
  const crlf = Buffer.from("exact\r\nblob\r\n", "ascii");
  const substitution = Buffer.from("commit=$Format:%H$\n", "ascii");
  const ignored = Buffer.from("archive must ignore, installer must include\n");
  const filtered = Buffer.from("raw filter bytes\r\n", "ascii");
  writeRepoFile(fixture, "docs/eol.txt", eolBlob);
  writeRepoFile(fixture, "docs/crlf.txt", crlf);
  writeRepoFile(fixture, "docs/subst.txt", substitution);
  writeRepoFile(fixture, "docs/archive-ignored.txt", ignored);
  writeRepoFile(fixture, "docs/filter.txt", filtered);
  runGit(fixture, ["add", "-A"]);
  for (const [path, bytes] of [
    ["docs/eol.txt", eolBlob],
    ["docs/crlf.txt", crlf],
    ["docs/subst.txt", substitution],
    ["docs/archive-ignored.txt", ignored],
    ["docs/filter.txt", filtered],
  ]) {
    const object = hashBlob(fixture, bytes);
    runGit(fixture, ["update-index", "--add", "--cacheinfo", `100644,${object},${path}`]);
  }
  fixture.commit = commitIndex(fixture, "raw Git object semantics");

  const marker = join(fixture.root, "filter-ran");
  const filterScript = join(fixture.root, "filter.mjs");
  writeFileSync(
    filterScript,
    `#!/usr/bin/env node\nimport { appendFileSync } from "node:fs";\nconst chunks = [];\nfor await (const chunk of process.stdin) chunks.push(chunk);\nappendFileSync(${JSON.stringify(marker)}, "called\\n");\nprocess.stdout.write("FILTERED-BY-GIT\\n");\n`,
  );
  chmodSync(filterScript, 0o755);
  // git 通过 sh 执行 filter：Windows 路径用 / 并加引号，避免反斜杠被吃掉
  runGit(fixture, ["config", "filter.hostile.smudge", `"${process.execPath.replaceAll("\\", "/")}" "${filterScript.replaceAll("\\", "/")}"`]);
  runGit(fixture, ["config", "filter.hostile.clean", `"${process.execPath.replaceAll("\\", "/")}" "${filterScript.replaceAll("\\", "/")}"`]);
  runGit(fixture, ["config", "filter.hostile.required", "true"]);

  const attributes = runGit(fixture, [
    "check-attr",
    "eol",
    "export-subst",
    "export-ignore",
    "filter",
    "--",
    "docs/eol.txt",
    "docs/subst.txt",
    "docs/archive-ignored.txt",
    "docs/filter.txt",
  ]).stdout;
  assert.match(attributes, /docs\/eol\.txt: eol: crlf/u);
  assert.match(attributes, /docs\/subst\.txt: export-subst: set/u);
  assert.match(attributes, /docs\/archive-ignored\.txt: export-ignore: set/u);
  assert.match(attributes, /docs\/filter\.txt: filter: hostile/u);

  const filteredEol = runGit(
    fixture,
    ["cat-file", "--filters", `${fixture.commit}:docs/eol.txt`],
    { binary: true },
  ).stdout;
  assert.deepEqual(filteredEol, Buffer.from("first\r\nsecond\r\n"));
  const filteredByGit = runGit(
    fixture,
    ["cat-file", "--filters", `${fixture.commit}:docs/filter.txt`],
    { binary: true },
  ).stdout;
  assert.deepEqual(filteredByGit, Buffer.from("FILTERED-BY-GIT\n"));
  assert.equal(existsSync(marker), true, "real Git did not invoke the smudge fixture");

  const archive = runGit(fixture, ["archive", "--format=tar", fixture.commit, "docs"], {
    binary: true,
  }).stdout;
  rmSync(marker, { force: true });
  const archived = parseTar(archive);
  assert.equal(archived.has("docs/archive-ignored.txt"), false);
  assert.deepEqual(
    archived.get("docs/subst.txt"),
    Buffer.from(`commit=${fixture.commit}\n`, "ascii"),
  );

  const expected = expectedInstallation(fixture, fixture.commit);
  assert.deepEqual(
    expected.files.find(({ path }) => path === "docs/eol.txt").bytes,
    eolBlob,
  );
  assert.deepEqual(
    expected.files.find(({ path }) => path === "docs/crlf.txt").bytes,
    crlf,
  );
  assert.deepEqual(
    expected.files.find(({ path }) => path === "docs/subst.txt").bytes,
    substitution,
  );
  assert.deepEqual(
    expected.files.find(({ path }) => path === "docs/filter.txt").bytes,
    filtered,
  );
  return { fixture, marker, eolBlob, crlf, substitution, ignored, filtered };
}

function parseTar(buffer) {
  const entries = new Map();
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const text = (start, length) => {
      const field = header.subarray(start, start + length);
      const nul = field.indexOf(0);
      return field.subarray(0, nul < 0 ? field.length : nul).toString("utf8");
    };
    const name = text(0, 100);
    const prefix = text(345, 155);
    const path = prefix.length > 0 ? `${prefix}/${name}` : name;
    const sizeText = text(124, 12).trim().replaceAll("\0", "");
    const size = sizeText.length === 0 ? 0 : Number.parseInt(sizeText, 8);
    assert.equal(Number.isSafeInteger(size), true, `invalid tar size for ${path}`);
    const type = header[156];
    const contentStart = offset + 512;
    if (type === 0 || type === 0x30) {
      entries.set(path, Buffer.from(buffer.subarray(contentStart, contentStart + size)));
    }
    offset = contentStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function runInstaller(args, options = {}) {
  const environment = { ...process.env, ...(options.env ?? {}) };
  if (options.umask === undefined) {
    return spawnSync(process.execPath, [installCliPath, ...args], {
      cwd: options.cwd ?? repositoryRoot,
      env: environment,
      encoding: "utf8",
      timeout: options.timeout ?? 60_000,
      maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
      shell: false,
      windowsHide: true,
    });
  }
  const wrapper = `
    import { spawnSync } from "node:child_process";
    process.umask(Number(process.env.PM_TEST_UMASK));
    const result = spawnSync(process.execPath, [process.env.PM_TEST_INSTALL_CLI, ...JSON.parse(process.env.PM_TEST_INSTALL_ARGS)], {
      cwd: process.env.PM_TEST_INSTALL_CWD,
      env: process.env,
      stdio: "inherit",
      shell: false,
      windowsHide: true,
    });
    if (result.error) throw result.error;
    process.exit(result.status ?? 1);
  `;
  return spawnSync(process.execPath, ["--input-type=module", "-e", wrapper], {
    cwd: options.cwd ?? repositoryRoot,
    env: {
      ...environment,
      PM_TEST_UMASK: String(options.umask),
      PM_TEST_INSTALL_CLI: installCliPath,
      PM_TEST_INSTALL_ARGS: JSON.stringify(args),
      PM_TEST_INSTALL_CWD: options.cwd ?? repositoryRoot,
    },
    encoding: "utf8",
    timeout: options.timeout ?? 60_000,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
}

function parseSingleJsonLine(text, label) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "", `${label}: expected one JSON line`);
  assert.equal(trimmed.split("\n").length, 1, `${label}: expected one line`);
  return JSON.parse(trimmed);
}

function assertFailure(result, expectedCode, label = expectedCode ?? "failure") {
  assert.equal(result.error, undefined, `${label}: spawn error ${result.error?.message}`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, label);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(typeof payload.error.code, "string", `${label}: code type`);
  assert.notEqual(payload.error.code.length, 0, `${label}: empty code`);
  assert.equal(typeof payload.error.message, "string", `${label}: message type`);
  assert.notEqual(payload.error.message.length, 0, `${label}: empty message`);
  if (expectedCode !== undefined) {
    assert.equal(payload.error.code, expectedCode, `${label}: error code`);
  }
  return payload;
}

function assertSuccess(result, keys, label = "success") {
  assert.equal(result.error, undefined, `${label}: spawn error ${result.error?.message}`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  const payload = parseSingleJsonLine(result.stdout, label);
  exactKeys(payload, keys, label);
  return payload;
}

function assertInstallPayload(payload, target, expected) {
  exactKeys(payload, ["dir", "commit", "files"], "install response");
  assert.equal(resolve(payload.dir), resolve(target));
  assert.equal(payload.commit, expected.commit);
  assert.equal(payload.files, expected.files.length);
}

function assertUpdatePayload(payload, target, expected, previous) {
  exactKeys(payload, ["dir", "commit", "files", "previous"], "update response");
  assert.equal(resolve(payload.dir), resolve(target));
  assert.equal(payload.commit, expected.commit);
  assert.equal(payload.files, expected.files.length);
  if (previous === null) {
    assert.equal(payload.previous, null);
  } else {
    exactKeys(payload.previous, ["dir", "commit"], "update.previous");
    assert.equal(resolve(payload.previous.dir), resolve(`${target}.previous`));
    assert.equal(payload.previous.commit, previous.commit);
  }
}

function assertRollbackPayload(payload, target, current, previous) {
  exactKeys(payload, ["dir", "commit", "previous"], "rollback response");
  assert.equal(resolve(payload.dir), resolve(target));
  assert.equal(payload.commit, current.commit);
  exactKeys(payload.previous, ["dir", "commit"], "rollback.previous");
  assert.equal(resolve(payload.previous.dir), resolve(`${target}.previous`));
  assert.equal(payload.previous.commit, previous.commit);
}

function fileMode(path) {
  return lstatSync(path).mode & 0o777;
}

function expectedDirectories(files) {
  const directories = new Set();
  for (const { path } of files) {
    const segments = path.split("/");
    for (let length = 1; length < segments.length; length += 1) {
      directories.add(segments.slice(0, length).join("/"));
    }
  }
  return utf8Sort(directories);
}

function installationInventory(root) {
  const directories = [];
  const fileLike = [];
  function visit(directory) {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      Buffer.compare(Buffer.from(left.name, "utf8"), Buffer.from(right.name, "utf8")),
    );
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const name = relative(root, path).split(sep).join("/");
      const stat = lstatSync(path);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        directories.push(name);
        visit(path);
      } else {
        fileLike.push({
          path: name,
          type: stat.isSymbolicLink()
            ? "symlink"
            : stat.isFile()
              ? "file"
              : "other",
        });
      }
    }
  }
  visit(root);
  return {
    directories: utf8Sort(directories),
    fileLike: fileLike.sort((left, right) =>
      Buffer.compare(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")),
    ),
  };
}

function readManifest(target) {
  const path = join(target, manifestName);
  const stat = lstatSync(path);
  assert.equal(stat.isFile(), true, "manifest must be a regular file");
  assert.equal(stat.isSymbolicLink(), false, "manifest must not be a symlink");
  if (POSIX_MODES) assert.equal(stat.mode & 0o777, 0o644, "manifest mode");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  exactKeys(manifest, ["contract", "version", "commit", "files"], "manifest");
  assert.equal(manifest.contract, "pm.skill-install");
  assert.equal(manifest.version, 1);
  assert.equal(Array.isArray(manifest.files), true);
  return manifest;
}

function assertCompleteInstallation(target, fixture, commit) {
  const rootStat = lstatSync(target);
  assert.equal(rootStat.isDirectory(), true, `${target}: installation directory`);
  assert.equal(rootStat.isSymbolicLink(), false, `${target}: installation symlink`);
  if (POSIX_MODES) assert.equal(rootStat.mode & 0o777, 0o755, `${target}: root mode`);
  const expected = expectedInstallation(fixture, commit);
  const manifest = readManifest(target);
  assert.equal(manifest.commit, commit);
  assert.equal(manifest.files.length, expected.files.length);
  const manifestPaths = manifest.files.map(({ path }, index) => {
    exactKeys(
      manifest.files[index],
      ["path", "mode", "bytes", "sha256"],
      `manifest.files[${index}]`,
    );
    return path;
  });
  assert.deepEqual(manifestPaths, utf8Sort(manifestPaths), "manifest UTF-8 order");
  assert.deepEqual(
    manifestPaths,
    expected.files.map(({ path }) => path),
    "manifest file paths",
  );
  assert.equal(manifestPaths.includes(manifestName), false);

  for (let index = 0; index < expected.files.length; index += 1) {
    const declared = manifest.files[index];
    const file = expected.files[index];
    assert.equal(declared.path, file.path);
    assert.equal(declared.bytes, file.size, `${file.path}: manifest byte count`);
    assert.equal(declared.sha256, file.sha256, `${file.path}: manifest hash`);
    const absolute = join(target, ...file.path.split("/"));
    const stat = lstatSync(absolute);
    assert.equal(stat.isFile(), true, `${file.path}: regular file`);
    assert.equal(stat.isSymbolicLink(), false, `${file.path}: not a symlink`);
    if (POSIX_MODES) assert.equal(stat.mode & 0o777, file.permission, `${file.path}: mode`);
    const bytes = readFileSync(absolute);
    assert.deepEqual(bytes, file.bytes, `${file.path}: exact Git blob bytes`);
  }

  const inventory = installationInventory(target);
  assert.deepEqual(inventory.directories, expectedDirectories(expected.files));
  for (const directory of inventory.directories) {
    if (POSIX_MODES) assert.equal(fileMode(join(target, ...directory.split("/"))), 0o755, `${directory}: mode`);
  }
  assert.deepEqual(
    inventory.fileLike,
    utf8Sort([...expected.files.map(({ path }) => path), manifestName]).map((path) => ({
      path,
      type: "file",
    })),
  );
  return { expected, manifest };
}

function completeInstallationStatus(target, fixture, commits) {
  if (!existsSync(target)) return { complete: false, reason: "absent" };
  for (const commit of commits) {
    try {
      assertCompleteInstallation(target, fixture, commit);
      return { complete: true, commit };
    } catch (error) {
      if (commit === commits.at(-1)) {
        return { complete: false, reason: error.message };
      }
    }
  }
  return { complete: false, reason: "unknown" };
}

function assertAtLeastOneComplete(target, fixture, commits) {
  const current = completeInstallationStatus(target, fixture, commits);
  const previous = completeInstallationStatus(`${target}.previous`, fixture, commits);
  assert.ok(
    current.complete || previous.complete,
    `neither target nor previous is complete: ${JSON.stringify({ current, previous })}`,
  );
  return { current, previous };
}

function filesystemSnapshot(root, options = {}) {
  if (!existsSync(root)) return null;
  const entries = [];
  function visit(path) {
    const stat = lstatSync(path);
    const name = relative(root, path).split(sep).join("/") || ".";
    const common = { name, mode: stat.mode & 0o777 };
    if (stat.isSymbolicLink()) {
      entries.push({ ...common, type: "symlink", target: readlinkSync(path) });
      return;
    }
    if (stat.isDirectory()) {
      entries.push({ ...common, type: "directory" });
      const children = readdirSync(path).sort((left, right) =>
        Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")),
      );
      for (const child of children) visit(join(path, child));
      return;
    }
    if (stat.isFile()) {
      const bytes = readFileSync(path);
      entries.push({
        ...common,
        type: "file",
        bytes: options.hashFiles
          ? createHash("sha256").update(bytes).digest("hex")
          : bytes.toString("base64"),
        size: bytes.byteLength,
      });
      return;
    }
    entries.push({ ...common, type: "other" });
  }
  visit(root);
  return entries;
}

function assertRefusalUnchanged(run, expectedCode, roots, label) {
  const before = roots.map((root) => filesystemSnapshot(root));
  const result = run();
  const after = roots.map((root) => filesystemSnapshot(root));
  assert.deepEqual(after, before, `${label}: filesystem changed after refusal`);
  return assertFailure(result, expectedCode, label);
}

function assertVerifyDifference(result, target, fixture, commit, expected) {
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, "");
  const payload = parseSingleJsonLine(result.stdout, "verify differences");
  exactKeys(
    payload,
    ["dir", "commit", "files", "ok", "modified", "missing", "extra"],
    "verify response",
  );
  assert.equal(resolve(payload.dir), resolve(target));
  assert.equal(payload.commit, commit);
  assert.equal(payload.files, expectedInstallation(fixture, commit).files.length);
  assert.equal(payload.ok, false);
  assert.deepEqual(payload.modified, utf8Sort(expected.modified));
  assert.deepEqual(payload.missing, utf8Sort(expected.missing));
  assert.deepEqual(payload.extra, utf8Sort(expected.extra));
  for (const key of ["modified", "missing", "extra"]) {
    assert.deepEqual(payload[key], utf8Sort(payload[key]), `${key}: UTF-8 order`);
  }
  return payload;
}

function assertVerifyClean(result, target, fixture, commit) {
  const payload = assertSuccess(
    result,
    ["dir", "commit", "files", "ok", "modified", "missing", "extra"],
    "verify clean",
  );
  assert.equal(resolve(payload.dir), resolve(target));
  assert.equal(payload.commit, commit);
  assert.equal(payload.files, expectedInstallation(fixture, commit).files.length);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.modified, []);
  assert.deepEqual(payload.missing, []);
  assert.deepEqual(payload.extra, []);
  return payload;
}

function installVersion(fixture, ref, target, options = {}) {
  return runInstaller(
    ["install", "--from", fixture.repo, "--ref", ref, "--to", target],
    { env: fixture.gitEnv, ...options },
  );
}

function updateVersion(fixture, ref, target, options = {}) {
  return runInstaller(
    ["update", "--from", fixture.repo, "--ref", ref, "--to", target],
    { env: fixture.gitEnv, ...options },
  );
}

function rollbackVersion(fixture, target, options = {}) {
  return runInstaller(["rollback", "--to", target], {
    env: fixture.gitEnv,
    ...options,
  });
}

function verifyVersion(fixture, target, options = {}) {
  return runInstaller(["verify", "--to", target], {
    env: fixture.gitEnv,
    ...options,
  });
}

function makeVerificationDamage(target) {
  writeFileSync(join(target, "README.md"), "modified bytes\n");
  chmodSync(join(target, "docs", "mode-only.txt"), 0o755);
  unlinkSync(join(target, "docs", "missing.txt"));
  writeFileSync(join(target, "extra.txt"), "extra regular file\n");
  mkdirSync(join(target, "empty-directory"));
  symlinkSync("README.md", join(target, "extra-link"));
  return {
    modified: ["README.md", "docs/mode-only.txt"],
    missing: ["docs/missing.txt"],
    extra: ["empty-directory", "extra-link", "extra.txt"],
  };
}

function cleanParentEntries(parent, target) {
  const expected = [basename(target)];
  if (existsSync(`${target}.previous`)) expected.push(basename(`${target}.previous`));
  assert.deepEqual(readdirSync(parent).sort(), expected.sort());
}

function unknownSiblingDirectories(parent, target) {
  const known = new Set([basename(target), basename(`${target}.previous`)]);
  return readdirSync(parent)
    .filter((name) => !known.has(name))
    .map((name) => join(parent, name))
    .filter((path) => {
      const stat = lstatSync(path);
      return stat.isDirectory() && !stat.isSymbolicLink();
    });
}

function startInstaller(args, options = {}) {
  const child = spawn(process.execPath, [installCliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    detached: options.detached ?? false,
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  let settled = false;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const completion = new Promise((resolveCompletion, rejectCompletion) => {
    child.once("error", (error) => {
      settled = true;
      rejectCompletion(error);
    });
    child.once("exit", (status, signal) => {
      settled = true;
      resolveCompletion({
        error: undefined,
        status,
        signal,
        stdout,
        stderr,
      });
    });
  });
  return {
    child,
    completion,
    get settled() {
      return settled;
    },
  };
}

function signalProcessGroup(running, signal) {
  if (process.platform === "win32") {
    return running.child.kill(signal);
  }
  process.kill(-running.child.pid, signal);
  return true;
}

function delay(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

async function waitForActivity(running, parent, target, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const unknown = unknownSiblingDirectories(parent, target);
    if (unknown.length > 0) return unknown;
    if (running.settled) {
      const result = await running.completion;
      assert.fail(`installer exited before exposing its sibling lock/temp: ${result.stderr}`);
    }
    await delay(2);
  }
  assert.fail("installer did not expose a same-level lock or temporary directory");
}

function assertLockPathMentioned(payload, candidates) {
  assert.ok(
    candidates.some(
      (path) =>
        payload.error.message.includes(path) ||
        payload.error.message.includes(basename(path)),
    ),
    `BUSY message did not identify any observed lock path: ${payload.error.message}`,
  );
}

function buildHeavyHarness() {
  if (heavyHarness !== null) return heavyHarness;
  const fixture = initializeRepository(null, "heavy-source");
  writeRequiredFiles(fixture, "heavy");
  const count = 2400;
  const bodySize = 16 * 1024;
  for (const version of ["A", "B", "C"]) {
    for (let index = 0; index < count; index += 1) {
      const prefix = Buffer.from(`${version}:${String(index).padStart(4, "0")}\n`);
      const bytes = Buffer.concat([
        prefix,
        Buffer.alloc(bodySize - prefix.length, version.charCodeAt(0)),
      ]);
      writeRepoFile(
        fixture,
        `docs/bulk/file-${String(index).padStart(4, "0")}.bin`,
        bytes,
      );
    }
    fixture[version.toLowerCase()] = commitAll(fixture, `heavy version ${version}`);
  }
  for (const commit of [fixture.a, fixture.b, fixture.c]) {
    const expected = expectedInstallation(fixture, commit);
    assert.equal(expected.files.length, count + 3);
  }
  const baselineParent = join(fixture.root, "baseline");
  mkdirSync(baselineParent);
  const baselineTarget = join(baselineParent, "skill");
  heavyHarness = {
    fixture,
    baselineParent,
    baselineTarget,
    baselineReady: false,
    sourceSnapshot: filesystemSnapshot(fixture.repo, { hashFiles: true }),
  };
  return heavyHarness;
}

function ensureHeavyBaseline() {
  const harness = buildHeavyHarness();
  if (harness.baselineReady) return harness;
  rmSync(harness.baselineParent, { recursive: true, force: true });
  mkdirSync(harness.baselineParent);
  const installed = assertSuccess(
    installVersion(harness.fixture, harness.fixture.a, harness.baselineTarget, {
      timeout: 180_000,
      maxBuffer: 256 * 1024 * 1024,
    }),
    ["dir", "commit", "files"],
    "heavy baseline install",
  );
  assertInstallPayload(
    installed,
    harness.baselineTarget,
    expectedInstallation(harness.fixture, harness.fixture.a),
  );
  const updated = assertSuccess(
    updateVersion(harness.fixture, harness.fixture.b, harness.baselineTarget, {
      timeout: 180_000,
      maxBuffer: 256 * 1024 * 1024,
    }),
    ["dir", "commit", "files", "previous"],
    "heavy baseline update",
  );
  assertUpdatePayload(
    updated,
    harness.baselineTarget,
    expectedInstallation(harness.fixture, harness.fixture.b),
    expectedInstallation(harness.fixture, harness.fixture.a),
  );
  assertCompleteInstallation(harness.baselineTarget, harness.fixture, harness.fixture.b);
  assertCompleteInstallation(
    `${harness.baselineTarget}.previous`,
    harness.fixture,
    harness.fixture.a,
  );
  assert.deepEqual(
    filesystemSnapshot(harness.fixture.repo, { hashFiles: true }),
    harness.sourceSnapshot,
    "heavy baseline changed the source repository",
  );
  harness.baselineReady = true;
  return harness;
}

function copyHeavyPair() {
  const harness = ensureHeavyBaseline();
  heavyRunNumber += 1;
  const parent = join(harness.fixture.root, `run-${String(heavyRunNumber).padStart(3, "0")}`);
  mkdirSync(parent);
  const target = join(parent, "skill");
  cpSync(harness.baselineTarget, target, { recursive: true });
  cpSync(`${harness.baselineTarget}.previous`, `${target}.previous`, {
    recursive: true,
  });
  assertCompleteInstallation(target, harness.fixture, harness.fixture.b);
  assertCompleteInstallation(`${target}.previous`, harness.fixture, harness.fixture.a);
  return { ...harness, parent, target };
}

function installerArgs(command, fixture, target, ref = null) {
  if (command === "rollback") return ["rollback", "--to", target];
  return [command, "--from", fixture.repo, "--ref", ref, "--to", target];
}

async function killAtOffsets(command, offsets) {
  const harness = ensureHeavyBaseline();
  let killed = 0;
  let completed = 0;
  for (const offset of offsets) {
    const run = copyHeavyPair();
    const args = installerArgs(
      command,
      run.fixture,
      run.target,
      command === "update" ? run.fixture.c : null,
    );
    const running = startInstaller(args, {
      env: run.fixture.gitEnv,
      detached: true,
    });
    await waitForActivity(running, run.parent, run.target, 30_000);
    if (offset > 0) await delay(offset);
    if (!running.settled) {
      signalProcessGroup(running, "SIGKILL");
      killed += 1;
      const result = await running.completion;
      assert.equal(result.signal, "SIGKILL", `${command} offset ${offset}`);
      await delay(20);
      assertAtLeastOneComplete(run.target, run.fixture, [
        run.fixture.a,
        run.fixture.b,
        run.fixture.c,
      ]);
      const leftovers = unknownSiblingDirectories(run.parent, run.target);
      assert.ok(leftovers.length > 0, `${command} offset ${offset}: no killed-process leftovers`);
      const beforeBusy = filesystemSnapshot(run.parent, { hashFiles: true });
      const busy = runInstaller(args, {
        env: run.fixture.gitEnv,
        timeout: 30_000,
      });
      const afterBusy = filesystemSnapshot(run.parent, { hashFiles: true });
      assert.deepEqual(
        afterBusy,
        beforeBusy,
        `${command} offset ${offset}: BUSY contender changed leftovers`,
      );
      const payload = assertFailure(busy, "BUSY", `${command} offset ${offset}: stale lock`);
      assertLockPathMentioned(payload, leftovers);
    } else {
      completed += 1;
      const result = await running.completion;
      if (command === "update") {
        assertUpdatePayload(
          assertSuccess(
            result,
            ["dir", "commit", "files", "previous"],
            `${command} offset ${offset}: completed`,
          ),
          run.target,
          expectedInstallation(run.fixture, run.fixture.c),
          expectedInstallation(run.fixture, run.fixture.b),
        );
      } else {
        assertRollbackPayload(
          assertSuccess(
            result,
            ["dir", "commit", "previous"],
            `${command} offset ${offset}: completed`,
          ),
          run.target,
          expectedInstallation(run.fixture, run.fixture.a),
          expectedInstallation(run.fixture, run.fixture.b),
        );
      }
      assertAtLeastOneComplete(run.target, run.fixture, [
        run.fixture.a,
        run.fixture.b,
        run.fixture.c,
      ]);
    }
    rmSync(run.parent, { recursive: true, force: true, maxRetries: 5 });
  }
  assert.ok(killed >= 6, `${command}: only ${killed}/${offsets.length} attempts were killed`);
  assert.equal(killed + completed, offsets.length);
  assert.deepEqual(
    filesystemSnapshot(harness.fixture.repo, { hashFiles: true }),
    harness.sourceSnapshot,
    `${command}: source repository changed`,
  );
  return { killed, completed };
}

test("help and malformed command lines are JSON-only and create no files", (t) => {
  const root = temporaryDirectory(t, "pm-install-help-");
  const beforeHelp = filesystemSnapshot(root);
  const help = runInstaller(["--help"], { cwd: root });
  assert.deepEqual(filesystemSnapshot(root), beforeHelp);
  assert.equal(help.error, undefined);
  assert.equal(help.signal, null);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stderr, "");
  const payload = parseSingleJsonLine(help.stdout, "help");
  assert.equal(payload !== null && typeof payload === "object", true);

  const invalidCases = [
    [],
    ["unknown"],
    ["install"],
    ["install", "--ref", "HEAD"],
    ["install", "--to", join(root, "target")],
    ["update", "--ref", "HEAD"],
    ["rollback"],
    ["verify"],
    ["verify", "--to"],
    ["verify", "--to", join(root, "x"), "--to", join(root, "y")],
    ["verify", "--to", join(root, "x"), "--unknown"],
    ["verify", "--to", join(root, "x"), "positional"],
  ];
  for (const [index, args] of invalidCases.entries()) {
    assertRefusalUnchanged(
      () => runInstaller(args, { cwd: root }),
      "INVALID_ARGUMENT",
      [root],
      `invalid syntax ${index}`,
    );
  }
});

test("install uses the selected commit whitelist, ignores dirty index/worktree state, and its installed project CLI runs", (t) => {
  const fixture = createVersionRepository(t, "whitelist-source");
  const expected = expectedInstallation(fixture, fixture.a);
  const parent = join(fixture.root, "installs");
  mkdirSync(parent);
  const target = join(parent, "skill");

  writeRepoFile(
    fixture,
    "src/project-cli.js",
    "#!/usr/bin/env node\nthrow new Error('STAGED-BYTES-MUST-NOT-INSTALL');\n",
    0o755,
  );
  runGit(fixture, ["add", "src/project-cli.js"]);
  writeRepoFile(fixture, "SKILL.md", "DIRTY-WORKTREE-MUST-NOT-INSTALL\n");
  removeRepoPath(fixture, "README.md");
  writeRepoFile(fixture, "docs/untracked.txt", "UNTRACKED-MUST-NOT-INSTALL\n");
  writeRepoFile(fixture, "docs/staged-only.txt", "STAGED-ONLY-MUST-NOT-INSTALL\n");
  runGit(fixture, ["add", "docs/staged-only.txt"]);
  const status = runGit(fixture, ["status", "--porcelain=v1"]).stdout;
  assert.match(status, /src\/project-cli\.js/u);
  assert.match(status, /SKILL\.md/u);
  assert.match(status, /docs\/untracked\.txt/u);

  const sourceBefore = filesystemSnapshot(fixture.repo);
  const result = installVersion(fixture, fixture.a, target);
  const sourceAfter = filesystemSnapshot(fixture.repo);
  assert.deepEqual(sourceAfter, sourceBefore, "install changed source Git/worktree bytes");
  const installed = assertSuccess(result, ["dir", "commit", "files"], "whitelist install");
  assertInstallPayload(installed, target, expected);
  assertCompleteInstallation(target, fixture, fixture.a);
  for (const excluded of [
    ".pm",
    ".pi",
    "AGENTS.md",
    "outside.txt",
    ".gitignore",
    "outside-link",
    "docs/untracked.txt",
    "docs/staged-only.txt",
  ]) {
    assert.equal(existsSync(join(target, ...excluded.split("/"))), false, excluded);
  }

  const cli = spawnSync(process.execPath, [join(target, "src", "project-cli.js"), "--help"], {
    cwd: target,
    env: isolatedGitEnvironment(join(fixture.root, "installed-home")),
    encoding: "utf8",
    timeout: 10_000,
    shell: false,
    windowsHide: true,
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stderr, "");
  const help = parseSingleJsonLine(cli.stdout, "installed project-cli help");
  assert.match(help.usage, /project-cli --help/u);
  assert.equal(existsSync(join(target, ".pm")), false);
});

test("raw Git blobs defeat CRLF checkout, eol attributes, export-subst, export-ignore, and filters", (t) => {
  const { fixture, marker, eolBlob, crlf, substitution, ignored, filtered } =
    createRawGitRepository(t);
  const parent = join(fixture.root, "installs");
  mkdirSync(parent);
  const target = join(parent, "skill");
  const sourceBefore = filesystemSnapshot(fixture.repo);
  assert.equal(
    existsSync(marker),
    false,
    "fixture left a configured Git filter marker before installer",
  );
  const result = installVersion(fixture, fixture.commit, target);
  assert.deepEqual(filesystemSnapshot(fixture.repo), sourceBefore);
  const payload = assertSuccess(result, ["dir", "commit", "files"], "raw install");
  assertInstallPayload(payload, target, expectedInstallation(fixture, fixture.commit));
  assertCompleteInstallation(target, fixture, fixture.commit);
  assert.deepEqual(readFileSync(join(target, "docs", "eol.txt")), eolBlob);
  assert.deepEqual(readFileSync(join(target, "docs", "crlf.txt")), crlf);
  assert.deepEqual(readFileSync(join(target, "docs", "subst.txt")), substitution);
  assert.deepEqual(readFileSync(join(target, "docs", "archive-ignored.txt")), ignored);
  assert.deepEqual(readFileSync(join(target, "docs", "filter.txt")), filtered);
  assert.equal(existsSync(join(target, ".gitattributes")), false);
  assert.equal(existsSync(marker), false, "installer invoked a configured Git filter");
});

test("old commits without optional directories install, and modes are exact under permissive and restrictive umasks", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX permission and umask contract");
    return;
  }
  const fixture = createVersionRepository(t, "mode-source");
  const parent = join(fixture.root, "installs");
  mkdirSync(parent);
  const sourceBefore = filesystemSnapshot(fixture.repo);

  const oldTarget = join(parent, "old");
  const oldPayload = assertSuccess(
    installVersion(fixture, fixture.old, oldTarget, { umask: 0o077 }),
    ["dir", "commit", "files"],
    "old commit install",
  );
  assertInstallPayload(oldPayload, oldTarget, expectedInstallation(fixture, fixture.old));
  assertCompleteInstallation(oldTarget, fixture, fixture.old);
  assert.deepEqual(readdirSync(oldTarget).sort(), [manifestName, "SKILL.md", "package.json", "src"].sort());

  for (const [name, mask] of [
    ["umask-000", 0o000],
    ["umask-077", 0o077],
  ]) {
    const target = join(parent, name);
    const payload = assertSuccess(
      installVersion(fixture, fixture.a, target, { umask: mask }),
      ["dir", "commit", "files"],
      name,
    );
    assertInstallPayload(payload, target, expectedInstallation(fixture, fixture.a));
    assertCompleteInstallation(target, fixture, fixture.a);
    assertPosixMode(fileMode(join(target, "src", "project-cli.js")), 0o755);
    assertPosixMode(fileMode(join(target, "scripts", "tool.js")), 0o755);
    assertPosixMode(fileMode(join(target, "SKILL.md")), 0o644);
  }
  assert.deepEqual(filesystemSnapshot(fixture.repo), sourceBefore);
});

test("invalid sources, refs, missing required files, symlinks, and submodules refuse without changing any directory", (t) => {
  const fixture = createVersionRepository(t, "invalid-source");
  const parent = join(fixture.root, "outputs");
  const nonGit = join(fixture.root, "not-git");
  mkdirSync(parent);
  mkdirSync(nonGit);
  mkdirSync(join(fixture.repo, "child"));

  const blob = hashBlob(fixture, "not a commit\n");
  const shellMarker = join(fixture.root, "SHELL-MUST-NOT-RUN");
  const badRefs = [
    ["missing-ref", "NOT_FOUND"],
    [blob, "NOT_FOUND"],
    ["-leading-option", "INVALID_ARGUMENT"],
    [`HEAD;touch ${shellMarker}`, "NOT_FOUND"],
  ];
  const missingRequired = ["SKILL.md", "package.json", "src/project-cli.js"].map(
    (path) =>
      syntheticCommit(
        fixture,
        fixture.a,
        ({ remove }) => remove(path),
        `missing ${path}`,
      ),
  );
  const symlinkObject = hashBlob(fixture, "../../outside\n");
  const symlinkCommit = syntheticCommit(
    fixture,
    fixture.a,
    ({ add }) => add("120000", symlinkObject, "docs/hostile-link"),
    "whitelisted symlink",
  );
  const submoduleCommit = syntheticCommit(
    fixture,
    fixture.a,
    ({ add }) => add("160000", fixture.old, "docs/hostile-submodule"),
    "whitelisted submodule",
  );
  assert.ok(
    gitTree(fixture, symlinkCommit).some(
      ({ path, mode }) => path === "docs/hostile-link" && mode === "120000",
    ),
  );
  assert.ok(
    gitTree(fixture, submoduleCommit).some(
      ({ path, mode, type }) =>
        path === "docs/hostile-submodule" && mode === "160000" && type === "commit",
    ),
  );

  assertRefusalUnchanged(
    () =>
      runInstaller([
        "install",
        "--from",
        nonGit,
        "--ref",
        "HEAD",
        "--to",
        join(parent, "non-git"),
      ], { env: fixture.gitEnv }),
    "NOT_GIT_REPOSITORY",
    [fixture.root],
    "non-Git source",
  );
  assertRefusalUnchanged(
    () =>
      runInstaller([
        "install",
        "--from",
        join(fixture.repo, "child"),
        "--ref",
        fixture.a,
        "--to",
        join(parent, "subdirectory-source"),
      ], { env: fixture.gitEnv }),
    undefined,
    [fixture.root],
    "source must be Git top-level",
  );
  for (const [index, [ref, code]] of badRefs.entries()) {
    assertRefusalUnchanged(
      () => installVersion(fixture, ref, join(parent, `bad-ref-${index}`)),
      code,
      [fixture.root],
      `bad ref ${index}`,
    );
  }
  assert.equal(existsSync(shellMarker), false);
  for (const [index, commit] of [
    ...missingRequired,
    symlinkCommit,
    submoduleCommit,
  ].entries()) {
    assertRefusalUnchanged(
      () => installVersion(fixture, commit, join(parent, `invalid-tree-${index}`)),
      "INVALID_SOURCE",
      [fixture.root],
      `invalid source tree ${index}`,
    );
  }
});

test("inherited GIT_* variables cannot redirect, trace, configure, or mutate installation reads", (t) => {
  const fixture = createVersionRepository(t, "git-environment-source");
  const decoy = initializeRepository(t, "git-environment-decoy");
  writeRequiredFiles(decoy, "decoy");
  writeRepoFile(decoy, "docs/version.txt", "DECOY\n");
  decoy.commit = commitAll(decoy, "decoy commit");
  assert.notEqual(decoy.commit, fixture.a);
  const parent = join(fixture.root, "installs");
  mkdirSync(parent);
  const target = join(parent, "skill");
  const trace = join(fixture.root, "git-trace-must-not-exist");
  const injectedExcludes = join(fixture.root, "injected-excludes");
  writeFileSync(injectedExcludes, "*\n");
  const sourceBefore = filesystemSnapshot(fixture.repo);
  const decoyBefore = filesystemSnapshot(decoy.repo);
  const result = installVersion(fixture, fixture.a, target, {
    env: {
      ...fixture.gitEnv,
      GIT_DIR: join(decoy.repo, ".git"),
      GIT_WORK_TREE: decoy.repo,
      GIT_INDEX_FILE: join(decoy.repo, ".git", "index"),
      GIT_OBJECT_DIRECTORY: join(decoy.repo, ".git", "objects"),
      GIT_COMMON_DIR: join(decoy.repo, ".git"),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(decoy.repo, ".git", "objects"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.excludesFile",
      GIT_CONFIG_VALUE_0: injectedExcludes,
      GIT_TRACE: trace,
    },
  });
  assert.deepEqual(filesystemSnapshot(fixture.repo), sourceBefore);
  assert.deepEqual(filesystemSnapshot(decoy.repo), decoyBefore);
  assert.equal(existsSync(trace), false);
  const payload = assertSuccess(result, ["dir", "commit", "files"], "clean Git environment");
  assertInstallPayload(payload, target, expectedInstallation(fixture, fixture.a));
  assertCompleteInstallation(target, fixture, fixture.a);
  assert.equal(readFileSync(join(target, "docs", "version.txt"), "utf8"), "A\n");
});

test("files, symlinks, empty directories, missing parents, and source-overlapping targets are refused byte-for-byte", (t) => {
  const fixture = createVersionRepository(t, "target-types-source");
  const parent = join(fixture.root, "targets");
  mkdirSync(parent);
  const fileTarget = join(parent, "file-target");
  const emptyTarget = join(parent, "empty-target");
  const referent = join(parent, "referent");
  const symlinkTarget = join(parent, "symlink-target");
  writeFileSync(fileTarget, "user-owned file\n");
  mkdirSync(emptyTarget);
  mkdirSync(referent);
  writeFileSync(join(referent, "guard"), "referent guard\n");
  symlinkSync(referent, symlinkTarget, "dir");

  assertRefusalUnchanged(
    () => installVersion(fixture, fixture.a, fileTarget),
    "TARGET_EXISTS",
    [fixture.root],
    "install over file",
  );
  assertRefusalUnchanged(
    () => installVersion(fixture, fixture.a, emptyTarget),
    "TARGET_EXISTS",
    [fixture.root],
    "install over empty directory",
  );
  assertRefusalUnchanged(
    () => installVersion(fixture, fixture.a, symlinkTarget),
    undefined,
    [fixture.root],
    "install to symlink",
  );

  for (const [name, target] of [
    ["file", fileTarget],
    ["empty", emptyTarget],
  ]) {
    for (const [command, invoke] of [
      ["update", () => updateVersion(fixture, fixture.b, target)],
      ["rollback", () => rollbackVersion(fixture, target)],
      ["verify", () => verifyVersion(fixture, target)],
    ]) {
      assertRefusalUnchanged(
        invoke,
        "NOT_INSTALLED",
        [fixture.root],
        `${command} ${name} target`,
      );
    }
  }
  for (const [command, invoke] of [
    ["update", () => updateVersion(fixture, fixture.b, symlinkTarget)],
    ["rollback", () => rollbackVersion(fixture, symlinkTarget)],
    ["verify", () => verifyVersion(fixture, symlinkTarget)],
  ]) {
    assertRefusalUnchanged(
      invoke,
      undefined,
      [fixture.root],
      `${command} symlink target`,
    );
  }

  const insideParent = join(fixture.repo, "nested");
  mkdirSync(insideParent);
  const inside = join(insideParent, "skill");
  for (const [command, invoke] of [
    ["install", () => installVersion(fixture, fixture.a, inside)],
    ["update", () => updateVersion(fixture, fixture.b, inside)],
  ]) {
    assertRefusalUnchanged(
      invoke,
      undefined,
      [fixture.root],
      `${command} target inside source`,
    );
  }
  assertRefusalUnchanged(
    () => installVersion(fixture, fixture.a, fixture.root),
    undefined,
    [fixture.root],
    "target contains source",
  );
  assertRefusalUnchanged(
    () => installVersion(fixture, fixture.a, join(parent, "missing", "skill")),
    undefined,
    [fixture.root],
    "missing target parent",
  );
});

test("install, verify, update, rollback, rollback again, and same-commit update preserve the two complete versions", (t) => {
  const fixture = createVersionRepository(t, "lifecycle-source");
  const parent = join(fixture.root, "installs");
  mkdirSync(parent);
  const target = join(parent, "skill");
  const sourceBefore = filesystemSnapshot(fixture.repo);

  const installed = assertSuccess(
    installVersion(fixture, fixture.a, target),
    ["dir", "commit", "files"],
    "lifecycle install",
  );
  assertInstallPayload(installed, target, expectedInstallation(fixture, fixture.a));
  assertCompleteInstallation(target, fixture, fixture.a);
  assertVerifyClean(verifyVersion(fixture, target), target, fixture, fixture.a);

  assertRefusalUnchanged(
    () => rollbackVersion(fixture, target),
    "NO_PREVIOUS",
    [parent, fixture.repo],
    "rollback without previous",
  );

  const updated = assertSuccess(
    updateVersion(fixture, fixture.b, target),
    ["dir", "commit", "files", "previous"],
    "lifecycle update",
  );
  assertUpdatePayload(
    updated,
    target,
    expectedInstallation(fixture, fixture.b),
    expectedInstallation(fixture, fixture.a),
  );
  assertCompleteInstallation(target, fixture, fixture.b);
  assertCompleteInstallation(`${target}.previous`, fixture, fixture.a);
  assertVerifyClean(verifyVersion(fixture, target), target, fixture, fixture.b);
  assertVerifyClean(
    verifyVersion(fixture, `${target}.previous`),
    `${target}.previous`,
    fixture,
    fixture.a,
  );

  const pairBeforeNoop = filesystemSnapshot(parent);
  const noop = assertSuccess(
    updateVersion(fixture, fixture.b, target),
    ["dir", "commit", "files", "previous"],
    "same commit update",
  );
  assertUpdatePayload(noop, target, expectedInstallation(fixture, fixture.b), null);
  assert.deepEqual(filesystemSnapshot(parent), pairBeforeNoop);

  const firstRollback = assertSuccess(
    rollbackVersion(fixture, target),
    ["dir", "commit", "previous"],
    "first rollback",
  );
  assertRollbackPayload(
    firstRollback,
    target,
    expectedInstallation(fixture, fixture.a),
    expectedInstallation(fixture, fixture.b),
  );
  assertCompleteInstallation(target, fixture, fixture.a);
  assertCompleteInstallation(`${target}.previous`, fixture, fixture.b);

  const secondRollback = assertSuccess(
    rollbackVersion(fixture, target),
    ["dir", "commit", "previous"],
    "second rollback",
  );
  assertRollbackPayload(
    secondRollback,
    target,
    expectedInstallation(fixture, fixture.b),
    expectedInstallation(fixture, fixture.a),
  );
  assertCompleteInstallation(target, fixture, fixture.b);
  assertCompleteInstallation(`${target}.previous`, fixture, fixture.a);
  cleanParentEntries(parent, target);
  assert.deepEqual(filesystemSnapshot(fixture.repo), sourceBefore);
});

test("updating twice keeps only the immediately previous version and leaves no normal-operation leftovers", (t) => {
  const fixture = createVersionRepository(t, "double-update-source");
  const parent = join(fixture.root, "installs");
  mkdirSync(parent);
  const target = join(parent, "skill");
  const sourceBefore = filesystemSnapshot(fixture.repo);
  assertInstallPayload(
    assertSuccess(installVersion(fixture, fixture.a, target), ["dir", "commit", "files"]),
    target,
    expectedInstallation(fixture, fixture.a),
  );
  assertUpdatePayload(
    assertSuccess(updateVersion(fixture, fixture.b, target), ["dir", "commit", "files", "previous"]),
    target,
    expectedInstallation(fixture, fixture.b),
    expectedInstallation(fixture, fixture.a),
  );
  assertUpdatePayload(
    assertSuccess(updateVersion(fixture, fixture.c, target), ["dir", "commit", "files", "previous"]),
    target,
    expectedInstallation(fixture, fixture.c),
    expectedInstallation(fixture, fixture.b),
  );
  assertCompleteInstallation(target, fixture, fixture.c);
  assertCompleteInstallation(`${target}.previous`, fixture, fixture.b);
  assert.equal(readFileSync(join(target, "docs", "version.txt"), "utf8"), "C\n");
  assert.equal(readFileSync(join(`${target}.previous`, "docs", "version.txt"), "utf8"), "B\n");
  cleanParentEntries(parent, target);
  assert.deepEqual(filesystemSnapshot(fixture.repo), sourceBefore);
});

test("modified, missing, mode-changed, regular-extra, empty-directory, and symlink-extra paths in DIR are read-only and block update and rollback", (t) => {
  if (process.platform === "win32") {
    t.skip("symbolic-link and POSIX mode verification contract");
    return;
  }
  const fixture = createVersionRepository(t, "modified-current-source");
  const parent = join(fixture.root, "installs");
  mkdirSync(parent);
  const target = join(parent, "skill");
  assertSuccess(installVersion(fixture, fixture.a, target), ["dir", "commit", "files"]);
  assertSuccess(updateVersion(fixture, fixture.b, target), ["dir", "commit", "files", "previous"]);
  const expected = makeVerificationDamage(target);

  const beforeVerify = filesystemSnapshot(parent);
  const verify = verifyVersion(fixture, target);
  assert.deepEqual(filesystemSnapshot(parent), beforeVerify, "verify changed DIR");
  assertVerifyDifference(verify, target, fixture, fixture.b, expected);
  assertRefusalUnchanged(
    () => updateVersion(fixture, fixture.c, target),
    "MODIFIED",
    [parent, fixture.repo],
    "update modified DIR",
  );
  assertRefusalUnchanged(
    () => rollbackVersion(fixture, target),
    "MODIFIED",
    [parent, fixture.repo],
    "rollback modified DIR",
  );
});

test("the same complete difference inventory in DIR.previous blocks both update and rollback byte-for-byte", (t) => {
  if (process.platform === "win32") {
    t.skip("symbolic-link and POSIX mode verification contract");
    return;
  }
  const fixture = createVersionRepository(t, "modified-previous-source");
  const parent = join(fixture.root, "installs");
  mkdirSync(parent);
  const target = join(parent, "skill");
  assertSuccess(installVersion(fixture, fixture.a, target), ["dir", "commit", "files"]);
  assertSuccess(updateVersion(fixture, fixture.b, target), ["dir", "commit", "files", "previous"]);
  const previous = `${target}.previous`;
  const expected = makeVerificationDamage(previous);

  const beforeVerify = filesystemSnapshot(parent);
  const verify = verifyVersion(fixture, previous);
  assert.deepEqual(filesystemSnapshot(parent), beforeVerify, "verify changed DIR.previous");
  assertVerifyDifference(verify, previous, fixture, fixture.a, expected);
  assertVerifyClean(verifyVersion(fixture, target), target, fixture, fixture.b);
  assertRefusalUnchanged(
    () => updateVersion(fixture, fixture.c, target),
    "MODIFIED",
    [parent, fixture.repo],
    "update modified previous",
  );
  assertRefusalUnchanged(
    () => rollbackVersion(fixture, target),
    "MODIFIED",
    [parent, fixture.repo],
    "rollback modified previous",
  );
});

test("hostile manifests cannot traverse, name absolute paths, duplicate entries, or add unknown fields", (t) => {
  const fixture = createVersionRepository(t, "hostile-manifest-source");
  const baselineParent = join(fixture.root, "baseline-install");
  mkdirSync(baselineParent);
  const baseline = join(baselineParent, "skill");
  assertSuccess(installVersion(fixture, fixture.a, baseline), ["dir", "commit", "files"]);
  assertSuccess(updateVersion(fixture, fixture.b, baseline), ["dir", "commit", "files", "previous"]);
  const sourceBefore = filesystemSnapshot(fixture.repo);
  const casesRoot = join(fixture.root, "manifest-cases");
  mkdirSync(casesRoot);

  const mutations = [
    ["parent traversal", (manifest) => { manifest.files[0].path = "../outside-guard"; }],
    ["nested traversal", (manifest) => { manifest.files[0].path = "docs/../outside-guard"; }],
    ["absolute path", (manifest, context) => { manifest.files[0].path = context.absoluteGuard; }],
    ["duplicate path", (manifest) => { manifest.files.push({ ...manifest.files[0] }); }],
    ["unknown root field", (manifest) => { manifest.unknown = true; }],
    ["unknown entry field", (manifest) => { manifest.files[0].unknown = true; }],
  ];

  for (const [index, [label, mutate]] of mutations.entries()) {
    const caseParent = join(casesRoot, `case-${index}`);
    mkdirSync(caseParent);
    const target = join(caseParent, "skill");
    cpSync(baseline, target, { recursive: true });
    cpSync(`${baseline}.previous`, `${target}.previous`, { recursive: true });
    const outsideGuard = join(caseParent, "outside-guard");
    const absoluteGuard = resolve(caseParent, "absolute-guard");
    writeFileSync(outsideGuard, "outside guard\n");
    writeFileSync(absoluteGuard, "absolute guard\n");
    const manifestPath = join(target, manifestName);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    mutate(manifest, { outsideGuard, absoluteGuard });
    writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);

    for (const [command, invoke] of [
      ["verify", () => verifyVersion(fixture, target)],
      ["update", () => updateVersion(fixture, fixture.c, target)],
      ["rollback", () => rollbackVersion(fixture, target)],
    ]) {
      assertRefusalUnchanged(
        invoke,
        "NOT_INSTALLED",
        [caseParent, fixture.repo],
        `${label}: ${command}`,
      );
    }
    assert.equal(readFileSync(outsideGuard, "utf8"), "outside guard\n");
    assert.equal(readFileSync(absoluteGuard, "utf8"), "absolute guard\n");
  }

  const previousParent = join(casesRoot, "hostile-previous");
  mkdirSync(previousParent);
  const previousTarget = join(previousParent, "skill");
  cpSync(baseline, previousTarget, { recursive: true });
  cpSync(`${baseline}.previous`, `${previousTarget}.previous`, { recursive: true });
  const previousManifestPath = join(`${previousTarget}.previous`, manifestName);
  const previousManifest = JSON.parse(readFileSync(previousManifestPath, "utf8"));
  previousManifest.unknown = true;
  writeFileSync(previousManifestPath, JSON.stringify(previousManifest));
  assertRefusalUnchanged(
    () => updateVersion(fixture, fixture.c, previousTarget),
    "NOT_INSTALLED",
    [previousParent, fixture.repo],
    "hostile previous update",
  );
  assertRefusalUnchanged(
    () => rollbackVersion(fixture, previousTarget),
    "NOT_INSTALLED",
    [previousParent, fixture.repo],
    "hostile previous rollback",
  );
  assert.deepEqual(filesystemSnapshot(fixture.repo), sourceBefore);
});

test("a live same-level lock returns BUSY, and a SIGKILL leaves a named stale lock and untouched complete version", { timeout: 180_000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("requires POSIX process-group SIGSTOP/SIGCONT/SIGKILL semantics");
    return;
  }
  const harness = ensureHeavyBaseline();

  const live = copyHeavyPair();
  const liveArgs = installerArgs("update", live.fixture, live.target, live.fixture.c);
  const running = startInstaller(liveArgs, { env: live.fixture.gitEnv, detached: true });
  t.after(() => {
    if (!running.settled) {
      try {
        signalProcessGroup(running, "SIGKILL");
      } catch {}
    }
  });
  await waitForActivity(running, live.parent, live.target, 30_000);
  signalProcessGroup(running, "SIGSTOP");
  await delay(20);
  const liveCandidates = unknownSiblingDirectories(live.parent, live.target);
  assert.ok(liveCandidates.length > 0);
  const beforeBusy = filesystemSnapshot(live.parent, { hashFiles: true });
  const busyResult = runInstaller(liveArgs, { env: live.fixture.gitEnv, timeout: 30_000 });
  assert.deepEqual(filesystemSnapshot(live.parent, { hashFiles: true }), beforeBusy);
  const busy = assertFailure(busyResult, "BUSY", "live lock contender");
  assertLockPathMentioned(busy, liveCandidates);
  signalProcessGroup(running, "SIGCONT");
  const finished = await running.completion;
  assertUpdatePayload(
    assertSuccess(finished, ["dir", "commit", "files", "previous"], "live lock owner"),
    live.target,
    expectedInstallation(live.fixture, live.fixture.c),
    expectedInstallation(live.fixture, live.fixture.b),
  );
  assertCompleteInstallation(live.target, live.fixture, live.fixture.c);
  assertCompleteInstallation(`${live.target}.previous`, live.fixture, live.fixture.b);
  cleanParentEntries(live.parent, live.target);
  rmSync(live.parent, { recursive: true, force: true, maxRetries: 5 });

  const stale = copyHeavyPair();
  const staleArgs = installerArgs("update", stale.fixture, stale.target, stale.fixture.c);
  const doomed = startInstaller(staleArgs, { env: stale.fixture.gitEnv, detached: true });
  await waitForActivity(doomed, stale.parent, stale.target, 30_000);
  signalProcessGroup(doomed, "SIGSTOP");
  await delay(20);
  signalProcessGroup(doomed, "SIGKILL");
  const killed = await doomed.completion;
  assert.equal(killed.signal, "SIGKILL");
  await delay(20);
  assertAtLeastOneComplete(stale.target, stale.fixture, [
    stale.fixture.a,
    stale.fixture.b,
    stale.fixture.c,
  ]);
  const staleCandidates = unknownSiblingDirectories(stale.parent, stale.target);
  assert.ok(staleCandidates.length > 0);
  const beforeStaleBusy = filesystemSnapshot(stale.parent, { hashFiles: true });
  const staleBusyResult = runInstaller(staleArgs, {
    env: stale.fixture.gitEnv,
    timeout: 30_000,
  });
  assert.deepEqual(
    filesystemSnapshot(stale.parent, { hashFiles: true }),
    beforeStaleBusy,
    "stale-lock refusal deleted or changed leftovers",
  );
  const staleBusy = assertFailure(staleBusyResult, "BUSY", "stale lock contender");
  assertLockPathMentioned(staleBusy, staleCandidates);
  rmSync(stale.parent, { recursive: true, force: true, maxRetries: 5 });
  assert.deepEqual(
    filesystemSnapshot(harness.fixture.repo, { hashFiles: true }),
    harness.sourceSnapshot,
  );
});

test("SIGKILL at many observable moments during update always leaves DIR or DIR.previous complete and preserves leftovers", { timeout: 300_000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("requires POSIX process-group SIGKILL semantics");
    return;
  }
  const result = await killAtOffsets("update", [0, 1, 3, 6, 10, 16, 24, 36, 52, 72, 100, 140]);
  assert.ok(result.killed >= 6);
});

test("SIGKILL at many observable moments during rollback always leaves DIR or DIR.previous complete and preserves leftovers", { timeout: 300_000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("requires POSIX process-group SIGKILL semantics");
    return;
  }
  const result = await killAtOffsets("rollback", [0, 1, 3, 6, 10, 16, 24, 36, 52, 72, 100, 140]);
  assert.ok(result.killed >= 6);
});
