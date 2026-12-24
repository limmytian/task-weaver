import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import test from "node:test";
import { alpineRemoteSources, assertChecksums, expandVersion, hash, publicUrl, safePath } from "./binary-source-lib.mjs";
import { inspectLocalImage, redactScannerHostPaths } from "./image-inspection-lib.mjs";
import { assertModifiedBusyboxEvidence } from "./busybox-modified-evidence.mjs";

test("source paths cannot escape the bundle or introduce shell options", () => {
  for (const path of ["../secret", "/etc/passwd", "-option", "a/../../b", "a//b", "a/./b", "a\\b", "a b"]) assert.throws(() => safePath(path));
  assert.equal(safePath("native-vips/vips-8.18.7.tar.xz"), "native-vips/vips-8.18.7.tar.xz");
  assert.equal(safePath("crate/tests/repr(C).rs"), "crate/tests/repr(C).rs");
});

test("source downloads reject credentials, private hosts, and cleartext URLs", () => {
  for (const url of ["http://github.com/a", "https://localhost/a", "https://127.0.0.1/a", "https://user:password@github.com/a", "https://github.com:444/a"]) assert.throws(() => publicUrl(url));
  assert.equal(publicUrl("https://github.com/libvips/libvips/releases"), "https://github.com/libvips/libvips/releases");
});

test("platform inspection fallback validates the actual local image CPU", () => {
  const result = (architecture) => ({ status: 0, stdout: JSON.stringify([{ Id: `sha256:${"a".repeat(64)}`, Os: "linux", Architecture: architecture }]) });
  let calls = 0;
  const execute = () => ++calls === 1 ? { status: 1 } : result("arm64");
  assert.equal(inspectLocalImage("fixture", "linux/arm64", execute).Architecture, "arm64");
  assert.equal(calls, 2);
  assert.throws(() => inspectLocalImage("fixture", "linux/arm64", () => result("amd64")));
});

test("scanner reports do not retain host cache paths", () => {
  const report = { unexpected: { nested: ["/home/example/cache/scanner.json", "C:\\Users\\example\\scanner.json", "/app/node_modules/component"] }, descriptor: { configuration: { db: { "cache-dir": "/Users/example/cache" } },
    db: { status: { path: "/Users/example/cache/vulnerability.db", built: "2026-09-28" } } }, matches: [] };
  const redacted = redactScannerHostPaths(report);
  assert.equal(redacted.descriptor.configuration.db["cache-dir"], "<local-cache-redacted>");
  assert.equal(redacted.descriptor.db.status.path, "<local-cache-redacted>");
  assert.deepEqual(redacted.unexpected.nested, ["<local-path-redacted>", "<local-path-redacted>", "/app/node_modules/component"]);
  assert.equal(redacted.descriptor.db.status.built, "2026-09-28");
  assert.equal(report.descriptor.db.status.path, "/Users/example/cache/vulnerability.db", "Input must not be mutated");
});

test("native version URLs expand only supported literals, never execute shell", () => {
  assert.equal(expandVersion("https://a/$(without_patch $VERSION_XML2)/${VERSION_XML2}", { VERSION_XML2: "2.15.4" }), "https://a/2.15/2.15.4");
  assert.equal(expandVersion("VER-${VERSION_FREETYPE//./-}", { VERSION_FREETYPE: "2.14.3" }), "VER-2-14-3");
  assert.throws(() => expandVersion("$(touch /tmp/unsafe)", {}));
  assert.throws(() => expandVersion("$UNKNOWN", {}));
});

test("Alpine sources require exact checksums and preserve source filenames", () => {
  const checksum = "a".repeat(128);
  const recipe = `pkgname=fixture\npkgver=1.2.3\npkgrel=4\nsource="source-$pkgver.tar.gz::https://github.com/fixture/archive/$pkgver.tar.gz\nlocal.patch\n"\nsha512sums="\n${checksum}  source-1.2.3.tar.gz\n"`;
  assert.deepEqual(alpineRemoteSources(recipe).files, [{ filename: "source-1.2.3.tar.gz", url: "https://github.com/fixture/archive/1.2.3.tar.gz", sha512: checksum }]);
  assert.equal(alpineRemoteSources(recipe).version, "1.2.3-r4");
  assert.throws(() => alpineRemoteSources(recipe.replace(checksum, "bad")));
  assert.throws(() => alpineRemoteSources("pkgname=unsupported\npkgver=1\npkgrel=0\n"));
  assert.equal(alpineRemoteSources("pkgname=alpine-base\npkgver=3.23.6\npkgrel=0\n").files.length, 0);
});

test("source locks verify SHA-256, Alpine SHA-512, and upstream Git blob identity", () => {
  const dir = mkdtempSync(join(tmpdir(), "tw-source-checksum-"));
  const path = join(dir, "fixture");
  const bytes = Buffer.from("public source fixture\n");
  writeFileSync(path, bytes);
  const file = { path: "fixture", sha256: hash(bytes), sha512: hash(bytes, "sha512"), gitBlob: hash(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]), "sha1") };
  try {
    assert.equal(assertChecksums(file, path), file.sha256);
    for (const key of ["sha256", "sha512", "gitBlob"]) assert.throws(() => assertChecksums({ ...file, [key]: "0".repeat(file[key].length) }, path));
    assert.throws(() => assertChecksums({ path: "fixture" }, path));
    assert.equal(assertChecksums({ path: "fixture" }, path, false), file.sha256);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("binary evidence verification fails on source, image, or license-text drift", () => {
  const directory = mkdtempSync(join(tmpdir(), "tw-binary-evidence-"));
  const root = join(directory, "release-artifacts/binary-sources");
  mkdirSync(root, { recursive: true });
  const save = (name, value) => writeFileSync(join(root, name), typeof value === "string" ? value : JSON.stringify(value));
  const imageId = `sha256:${"a".repeat(64)}`;
  const image = { image: "fixture", imageId, platform: "linux/arm64", report: "image.json" };
  save("source", "source");
  save("license", "notice");
  save("librsvg-post-edit-Cargo.lock", "lock");
  save("librsvg-release-Cargo.lock", "lock");
  save("lock.json", { schemaVersion: 1, images: [image], components: [{ id: "runtime", family: "runtime", version: "24.21.0" }],
    files: [{ path: "source", sha256: hash("source") }], rustVendoring: { postEditLockVerified: true, verification: "rust.json", postEditCargoLockSha256: hash("lock") } });
  save("inventory.json", { inventory: [image] });
  const report = { imageId, runtime: { version: "24.21.0" }, osSourcePackages: [], nativeLibraries: [], runtimeNoticeVerified: true, runtimeNoticesSha256: hash("notice") };
  save("image.json", report);
  save("license-extraction.json", { failures: [], evidence: [{ path: "license", sha256: hash("notice") }], componentsWithoutArchiveLicenseText: [] });
  const rust = { passed: true, newRegistryPackages: 0, postEditCargoLockSha256: hash("lock"), postEditRegistryPackages: 0 };
  save("rust.json", rust);
  save("rust-lock-verification.json", rust);
  save("license-texts.txt", "notice");
  save("runtime-source-NOTICES.txt", "notice");
  save("notice-case-resolutions.json", { sourceLockSha256: hash(readFileSync(join(root, "lock.json"))), noticeBundleSha256: hash("notice"), resolutions: [], unresolvedTechnicalCases: [] });
  save("rust-license-declarations.json", { declarations: [] });
  save("replacement.json", { passed: true, markerObserved: true, missingLibraryControlFailed: true });
  const script = join(import.meta.dirname, "verify-binary-source-evidence.mjs");
  const run = () => spawnSync(process.execPath, [script, join(root, "lock.json"), root, join(root, "replacement.json")], { cwd: directory, encoding: "utf8" });
  try {
    assert.equal(run().status, 0);
    const originalLock = JSON.parse(readFileSync(join(root, "lock.json")));
    const pkg = { P: "busybox", V: "1.37.0-r30", o: "busybox", c: "fixture" };
    const busyboxLock = { ...originalLock, components: [...originalLock.components,
      { id: "alpine-busybox", family: "alpine", origin: pkg.o, commit: pkg.c, packages: [{ name: pkg.P, version: pkg.V }] }] };
    save("lock.json", busyboxLock);
    save("notice-case-resolutions.json", { sourceLockSha256: hash(readFileSync(join(root, "lock.json"))), noticeBundleSha256: hash("notice"), resolutions: [], unresolvedTechnicalCases: [] });
    const checksum = `Q1${"a".repeat(27)}=`;
    const integrity = { packageChecksum: checksum, actualPackageChecksum: checksum, sha256: "a".repeat(64) };
    save("image.json", { ...report, osSourcePackages: [pkg], busyboxPackageIntegrity: integrity });
    assert.equal(run().status, 0, "An unchanged packaged BusyBox should pass");
    save("image.json", { ...report, osSourcePackages: [pkg] });
    assert.notEqual(run().status, 0, "Missing BusyBox checksum must fail closed");
    save("image.json", { ...report, osSourcePackages: [pkg], busyboxPackageIntegrity: { ...integrity, actualPackageChecksum: `Q1${"b".repeat(27)}=` } });
    assert.notEqual(run().status, 0, "Modified BusyBox must not inherit package source evidence");
    save("lock.json", originalLock);
    save("notice-case-resolutions.json", { sourceLockSha256: hash(readFileSync(join(root, "lock.json"))), noticeBundleSha256: hash("notice"), resolutions: [], unresolvedTechnicalCases: [] });
    save("image.json", report);
    assert.equal(run().status, 0);
    const packageScript = join(import.meta.dirname, "package-binary-source-evidence.mjs");
    const pack = () => spawnSync(process.execPath, [packageScript, join(root, "lock.json")], { cwd: directory, encoding: "utf8" });
    assert.equal(pack().status, 0);
    const archive = join(root, "corresponding-source-candidate.tar.gz");
    const first = hash(readFileSync(archive));
    const packageReport = JSON.parse(readFileSync(join(root, "source-package.json")));
    assert.equal(packageReport.distributionApproved, false);
    assert.match(packageReport.limitation, /owner review and explicit publication authorization/);
    assert.doesNotMatch(packageReport.limitation, /unresolved notice/);
    assert.equal(pack().status, 0);
    assert.equal(hash(readFileSync(archive)), first, "Repeated packaging must have identical bytes");
    const extracted = spawnSync("tar", ["-xOf", archive, "--", "source"], { encoding: "utf8" });
    assert.equal(extracted.status, 0);
    assert.equal(extracted.stdout, "source");
    const buildDirectory = join(directory, "release-artifacts/busybox-build/arm64");
    const bindingDirectory = join(directory, "release-artifacts/busybox-build/images", imageId.slice(7));
    const layerDirectory = join(directory, "release-artifacts/busybox-layers", imageId.slice(7));
    mkdirSync(buildDirectory, { recursive: true });
    mkdirSync(bindingDirectory, { recursive: true });
    mkdirSync(layerDirectory, { recursive: true });
    mkdirSync(join(directory, "scripts"), { recursive: true });
    for (const name of ["build-reviewed-busybox.mjs", "binary-source-lib.mjs", "release-platforms.mjs"]) copyFileSync(resolve(`scripts/${name}`), join(directory, "scripts", name));
    for (const [path, value] of [[join(buildDirectory, "Dockerfile"), "recipe"], [join(buildDirectory, "patch-list"), "patches"],
      [join(buildDirectory, "verification.json"), "build-report"], [join(bindingDirectory, "verification.json"), "image-binding"],
      [join(layerDirectory, "verification.json"), "layer-report"]]) writeFileSync(path, value);
    const verified = JSON.parse(readFileSync(join(root, "binary-source-verification.json")));
    verified.modifiedBusybox = [{ imageId, platform: "linux/arm64", binarySha256: hash("binary"),
      buildScriptSha256: hash(readFileSync(join(directory, "scripts/build-reviewed-busybox.mjs"))), dockerfileSha256: hash("recipe"),
      patchListSha256: hash("patches"), buildReportSha256: hash("build-report"), bindingSha256: hash("image-binding"), layerReportSha256: hash("layer-report") }];
    save("binary-source-verification.json", verified);
    assert.equal(pack().status, 0);
    const listing = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
    assert.equal(listing.status, 0);
    assert.match(listing.stdout, /busybox-build\/Dockerfile/);
    assert.match(listing.stdout, /busybox-build\/build-reviewed-busybox.mjs/);
    assert.match(listing.stdout, /busybox-build\/source-index.json/);
    assert.doesNotMatch(listing.stdout, /^busybox-build\/busybox$/m, "Compiled BusyBox must not enter source sidecar");
    writeFileSync(join(buildDirectory, "Dockerfile"), "changed");
    assert.notEqual(pack().status, 0, "Changed build recipe must fail closed");
    save("source", "changed");
    assert.notEqual(run().status, 0);
    save("source", "source");
    save("image.json", { ...report, imageId: `sha256:${"b".repeat(64)}` });
    assert.notEqual(run().status, 0);
    save("image.json", report);
    save("license", "changed");
    assert.notEqual(run().status, 0);
    save("license", "notice");
    save("image.json", { ...report, runtimeNoticeVerified: false });
    assert.notEqual(run().status, 0, "Missing delivered notices must fail closed");
    save("image.json", report);
    save("runtime-source-NOTICES.txt", "changed");
    assert.notEqual(run().status, 0, "Notice bundle drift must fail closed");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("source sidecar delivers verified source-only vendor files, not raw native payload containers", () => {
  const directory = mkdtempSync(join(tmpdir(), "tw-source-only-package-"));
  const root = join(directory, "release-artifacts/binary-sources");
  mkdirSync(root, { recursive: true });
  const save = (name, value) => {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), typeof value === "string" ? value : JSON.stringify(value));
  };
  const lock = { files: [{ path: "rust-crates/fixture.crate", sha256: hash("native payload") },
    { path: "rust-docs.tar.xz", kind: "notice-container", sha256: hash("docs payload") }] };
  save("lock.json", lock);
  save("rust-crates/fixture.crate", "native payload");
  save("rust-docs.tar.xz", "docs payload");
  save("local-vendor/fixture/Cargo.toml", "[package]\nname = 'fixture'\n");
  save("binary-source-verification.json", { sourceLockSha256: hash(readFileSync(join(root, "lock.json"))), sourceIntegrityPassed: true });
  for (const name of ["license-texts.txt", "license-extraction.json", "runtime-source-NOTICES.txt", "notice-case-resolutions.json",
    "librsvg-release-Cargo.lock", "librsvg-post-edit-Cargo.lock", "rust-lock-verification.json", "rust-license-declarations.json",
    "linux-rust-source-coverage.json", "aarch64-unknown-linux-musl-source-tree.txt", "aarch64-unknown-linux-gnu-source-tree.txt"]) save(name, "fixture");
  save("linux-rust-source-coverage.json", { trees: [{ target: "aarch64-unknown-linux-musl" }, { target: "aarch64-unknown-linux-gnu" }] });
  save("license-extraction.json", { evidence: [] });
  save("rust-source-delivery.json", { linuxTreeReplayPassed: true, files: [{ path: "rust-vendor/fixture/Cargo.toml",
    sourcePath: "local-vendor/fixture/Cargo.toml", sha256: hash(readFileSync(join(root, "local-vendor/fixture/Cargo.toml"))), mode: 0o644 }],
    omittedImportLibraries: [{ path: "rust-vendor/fixture/tests/native.a", sha256: hash("omitted"), reason: "native test fixture" }] });
  const pack = () => spawnSync(process.execPath, [join(import.meta.dirname, "package-binary-source-evidence.mjs"), join(root, "lock.json")], { cwd: directory, encoding: "utf8" });
  try {
    const result = pack();
    assert.equal(result.status, 0, result.stderr);
    const archive = join(root, "corresponding-source-candidate.tar.gz");
    const members = spawnSync("tar", ["-tf", archive], { encoding: "utf8" }).stdout;
    assert.match(members, /^rust-vendor\/fixture\/Cargo.toml$/m);
    assert.doesNotMatch(members, /fixture\.crate|rust-docs\.tar\.xz|native\.a|local-vendor/);
    const index = spawnSync("tar", ["-xOf", archive, "--", "rust-source-delivery.json"], { encoding: "utf8" }).stdout;
    assert.doesNotMatch(index, /sourcePath|local-vendor/);
    save("local-vendor/fixture/Cargo.toml", "changed");
    assert.notEqual(pack().status, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("BusyBox build source planning rejects an unreviewed baseline before network access", () => {
  const directory = mkdtempSync(join(tmpdir(), "tw-busybox-plan-"));
  try {
    const manifest = join(directory, "source-lock.json");
    writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, components: [{ id: "alpine-busybox", commit: "other" }], files: [] }));
    const result = spawnSync(process.execPath, [resolve("scripts/prepare-busybox-build-sources.mjs"), manifest], { cwd: directory, encoding: "utf8", timeout: 5000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unexpected BusyBox source baseline/);
    assert.equal(existsSync(join(directory, "release-artifacts")), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("BusyBox builds reject missing source provenance before invoking Docker", () => {
  const directory = mkdtempSync(join(tmpdir(), "tw-busybox-build-"));
  try {
    const manifest = join(directory, "source-lock.json");
    writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, components: [], files: [] }));
    const result = spawnSync(process.execPath, [resolve("scripts/build-reviewed-busybox.mjs"), manifest, "linux/arm64"], { cwd: directory, encoding: "utf8", timeout: 5000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Reviewed BusyBox source plan is required/);
    assert.doesNotMatch(result.stderr, /docker/);
    writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, busyboxBuildInputs: { configuration: "original-alpine",
      staticLibraries: ["alpine-utmps", "alpine-skalibs"], patch: "alpine-busybox/recipe/0044-wget-control-chars-or-spaces-in-url.patch" },
      components: [{ id: "alpine-busybox", commit: "changed" }], files: [] }));
    const changed = spawnSync(process.execPath, [resolve("scripts/build-reviewed-busybox.mjs"), manifest, "linux/arm64"], { cwd: directory, encoding: "utf8", timeout: 5000 });
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /Unexpected alpine-busybox source commit/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("BusyBox image binding rejects a changed source lock before invoking Docker", () => {
  const directory = mkdtempSync(join(tmpdir(), "tw-busybox-image-"));
  try {
    const root = join(directory, "release-artifacts", "busybox-build", "arm64");
    mkdirSync(root, { recursive: true });
    const manifest = join(directory, "source-lock.json");
    writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, files: [] }));
    writeFileSync(join(root, "verification.json"), JSON.stringify({ platform: "linux/arm64", sourceLockSha256: "0".repeat(64) }));
    const result = spawnSync(process.execPath, [resolve("scripts/verify-busybox-build-image.mjs"), manifest, "fixture:latest", "linux/arm64"], { cwd: directory, encoding: "utf8", timeout: 5000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Build source lock changed/);
    assert.doesNotMatch(result.stderr, /docker/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("BusyBox layer inspection rejects invalid expected hashes before Docker", () => {
  const result = spawnSync(process.execPath, [resolve("scripts/verify-busybox-layers.mjs"), "fixture:latest", "linux/arm64", "invalid"], { encoding: "utf8", timeout: 5000 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Expected BusyBox SHA-256 is required/);
  assert.doesNotMatch(result.stderr, /docker/);
});

test("BusyBox image builder rejects unsafe image references before Docker", () => {
  const result = spawnSync(process.execPath, [resolve("scripts/build-busybox-image.mjs"), "bad image", "fixture:result", "linux/arm64"], { encoding: "utf8", timeout: 5000 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unsupported image reference/);
  assert.doesNotMatch(result.stderr, /docker/);
});


test("modified BusyBox evidence binds source, build, image and layers", () => {
  const original = process.cwd();
  const directory = mkdtempSync(join(tmpdir(), "tw-busybox-modified-"));
  try {
    mkdirSync(join(directory, "scripts"), { recursive: true });
    copyFileSync(resolve("scripts/build-reviewed-busybox.mjs"), join(directory, "scripts/build-reviewed-busybox.mjs"));
    const image = { imageId: `sha256:${"a".repeat(64)}`, platform: "linux/arm64" };
    const lockBytes = Buffer.from(JSON.stringify({ busyboxBuildInputs: { configuration: "original-alpine", patch: "alpine-busybox/recipe/0044-wget-control-chars-or-spaces-in-url.patch", staticLibraries: ["alpine-utmps", "alpine-skalibs"] } }));
    const lock = JSON.parse(lockBytes);
    const root = join(directory, "release-artifacts");
    const buildRoot = join(root, "busybox-build/arm64");
    const bindingRoot = join(root, "busybox-build/images", image.imageId.slice(7));
    const layerRoot = join(root, "busybox-layers", image.imageId.slice(7));
    for (const path of [buildRoot, bindingRoot, layerRoot]) mkdirSync(path, { recursive: true });
    for (const [name, contents] of [["busybox", "binary"], ["Dockerfile", "recipe"], ["patch-list", "patches"]]) writeFileSync(join(buildRoot, name), contents);
    const build = { platform: image.platform, sourceLockSha256: hash(lockBytes), patchCount: 49, sourceDateEpoch: 1767225600,
      builderImageId: `sha256:${"c".repeat(64)}`, compilerInputs: [`${"d".repeat(64)}  /usr/bin/gcc`, `${"e".repeat(64)}  /usr/bin/ld`, `${"f".repeat(64)}  /lib/apk/db/installed`],
      staticLibrarySha256: ["a3505c4a591ffe7433c524676f36c34c2c5a09214919c342e134bf3a394a7b17", "d5ebd65ca3d2902e78b3fd87ae90c6bc51fa1ad865a11c52232b2d03617a6c5a"],
      binarySha256: hash("binary"), dockerfileSha256: hash("recipe"), patchListSha256: hash("patches"),
      buildScriptSha256: hash(readFileSync(join(directory, "scripts/build-reviewed-busybox.mjs"))) };
    const buildBytes = Buffer.from(JSON.stringify(build));
    writeFileSync(join(buildRoot, "verification.json"), buildBytes);
    const binding = { passed: true, imageId: image.imageId, platform: image.platform, sourceLockSha256: hash(lockBytes), binarySha256: build.binarySha256, buildReportSha256: hash(buildBytes) };
    const layers = { passed: true, imageId: image.imageId, platform: image.platform, expectedSha256: build.binarySha256, findings: [{ sha256: build.binarySha256 }] };
    writeFileSync(join(bindingRoot, "verification.json"), JSON.stringify(binding));
    writeFileSync(join(layerRoot, "verification.json"), JSON.stringify(layers));
    const imageReport = { busyboxPackageIntegrity: { sha256: build.binarySha256 } };
    process.chdir(directory);
    assert.equal(assertModifiedBusyboxEvidence(image, imageReport, lock, lockBytes).binarySha256, build.binarySha256);
    assert.throws(() => assertModifiedBusyboxEvidence(image, { busyboxPackageIntegrity: { sha256: "0".repeat(64) } }, lock, lockBytes));
    assert.throws(() => assertModifiedBusyboxEvidence(image, imageReport, lock, Buffer.from("different")));
    writeFileSync(join(layerRoot, "verification.json"), JSON.stringify({ ...layers, findings: [{ sha256: "0".repeat(64) }] }));
    assert.throws(() => assertModifiedBusyboxEvidence(image, imageReport, lock, lockBytes));
  } finally { process.chdir(original); rmSync(directory, { recursive: true, force: true }); }
});
