// DSH Desktop 0.3.0-rc.2 keeps the rc.1 split between the agent loop,
// prompt projection and session store. These small fixtures pin the rc.2
// shapes that moved away from the pre-0.3 anchors.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ALL_PATCHES,
  applyReplacementsToText,
  patchDrift,
  patchStatusDetail,
  targetFiles,
} from "../lib/core.js";

const patch = (id) => {
  const found = ALL_PATCHES.find((row) => row.id === id);
  assert.ok(found, `patch #${id} must exist`);
  return found;
};

const RC2_LOOP = [
  "\tfor (const { message, intent } of assembly.systemUpdates(!firstAttempt)) this.session.append(\"system/message\", {",
  "\t\tturn,",
  "\t\tstep,",
  "\t\tmessage",
  "\t}, intent);",
  "",
].join("\n");

const RC2_DEEPSEEK = [
  "\tconst messages = [];",
  "\tlet historySystem;",
  "\tfor (const message of history) {",
  "\t\tif (message.role === \"system\") {",
  "\t\t\tif (text.length === 0) continue;",
  "\t\t\tif (inHistory && messages.length > 0) systemUpdates.push({",
  "\t\t\t\trole: \"system\",",
  "\t\t\t\tcontent: [{",
  "\t\t\t\t\ttype: \"text\",",
  "\t\t\t\t\ttext",
  "\t\t\t\t}]",
  "\t\t\t});",
  "\t\t\telse historySystem = [historySystem, text].filter(Boolean).join(\"\\n\\n\");",
  "\t\t\tcontinue;",
  "\t\t}",
  "\t}",
  "",
].join("\n");

const RC2_PROMPT = [
  "function rebuildSystemPrompt(previous, eligibleSections, complete) {",
  "\treturn { role: \"system\", content: [], source: { kind: \"system-prompt\", reset: true } };",
  "}",
  "class Rc2PromptProjection {",
  "\tasync assemble(context) {",
  "\t\tconst scope = context.scope;",
  "\t\tconst assembly = { sections: [], tools: [] };",
  "\t\tconst transformed = await this.ctx.waterfall(scopeTarget(this, scope), \"system-prompt/assemble\", assembly, context, () => Promise.resolve(assembly));",
  "\t\tconst presentation = {",
  "\t\t\t...transformed,",
  "\t\t\tsections: [...transformed.sections].sort(comparePromptSections)",
  "\t\t};",
  "\t\treturn { ...presentation, tools: assembly.tools, systemUpdates: (retry) => this.systemUpdates(session, renderedSections, retry) };",
  "\t}",
  "\tsystemUpdates(session, sections, retry) {",
  "\t\tconst state = this.admission.stateOf(session);",
  "\t\tif (retry && !state.needsRebuild) return [];",
  "\t\tconst admission = assembleSystemAdmission(state, sections);",
  "\t\tif (admission.kind === \"append\") return admission.messages;",
  "\t\treturn [admission.message];",
  "\t}",
  "}",
  "",
].join("\n");

const RC2_STORE = [
  "class Rc2DerivedMessages {",
  "\tderived = [];",
  "\tderivedNodes = 0;",
  "\tderivedGeneration = 0;",
  "\tderiveMessages() {",
  "\t\tconst surface = this.surface;",
  "\t\tconst nodes = surface.nodes;",
  "\t\tconst generation = surface.contentGeneration;",
  "\t\tif (generation !== this.derivedGeneration) {",
  "\t\t\tthis.derived = [];",
  "\t\t\tthis.derivedNodes = 0;",
  "\t\t\tthis.derivedGeneration = generation;",
  "\t\t}",
  "\t\tfor (const seq of nodes.slice(this.derivedNodes)) {",
  "\t\t\tconst msg = this.deriveEventMessage(this.log[seq]);",
  "\t\t\tif (msg) this.derived.push(msg);",
  "\t\t}",
  "\t\tthis.derivedNodes = nodes.length;",
  "\t\treturn [...this.derived];",
  "\t}",
  "\tderiveEventMessage(event) {",
  "\t\treturn event.data;",
  "\t}",
  "}",
  "",
].join("\n");

function makeHost(version = "0.3.0-rc.2") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-rc2-"));
  const base = path.join(root, "app", "dsh", "node_modules", "@deepseek-ai");
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const write = (pkg, file, text) => {
    const target = path.join(base, pkg, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    return target;
  };
  for (const pkg of ["dsh-agent-loop", "dsh-system-prompt", "dsh-session", "dsh-session-store", "dsh-llm-deepseek"]) {
    write(pkg, "package.json", JSON.stringify({ name: `@deepseek-ai/${pkg}`, version }));
  }
  const files = {
    loop: write("dsh-agent-loop", "lib/index.js", RC2_LOOP),
    prompt: write("dsh-system-prompt", "lib/index.js", RC2_PROMPT),
    session: write("dsh-session", "lib/index.js", "export const sessionTypes = true;\n"),
    store: write("dsh-session-store", "lib/index.js", RC2_STORE),
    deepseek: write("dsh-llm-deepseek", "lib/index.js", RC2_DEEPSEEK),
  };
  return { root, base, home, files, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("0.3.0-rc.2 resolves prompt projection and derived history to their new owners", (t) => {
  const host = makeHost();
  t.after(host.close);
  const targets = targetFiles(host.base, host.home);
  assert.deepEqual(targets["agent-loop"], [host.files.loop]);
  assert.deepEqual(targets["session"], [host.files.session]);
  assert.deepEqual(targets["prompt-update"], [host.files.prompt]);
  assert.deepEqual(targets["derived-session"], [host.files.store]);
});

test("0.3.0-rc.2 applies #55/#58/#87/#88 in their split modules and retires legacy #72", async (t) => {
  const host = makeHost();
  t.after(host.close);
  const options = { surface: "desktop", dshHome: host.home };
  const ids = [55, 58, 72, 87, 88];
  const selected = ALL_PATCHES.filter((row) => ids.includes(row.id));

  const before = await patchStatusDetail(host.base, selected, options);
  assert.equal(before.status[55], "pending");
  assert.equal(before.status[58], "pending");
  assert.equal(before.status[87], "pending");
  assert.equal(before.status[72], "na");
  assert.match(before.files[72][0].reason, /명명된 섹션/);
  assert.equal(before.files[55][0].path, host.files.prompt);
  assert.equal(before.files[58][0].path, host.files.store);

  const first55 = applyReplacementsToText(RC2_PROMPT, patch(55));
  assert.equal(first55.changed, true);
  const first87 = applyReplacementsToText(first55.text, patch(87));
  assert.equal(first87.changed, true);
  assert.match(first87.text, /dshPurgeRepair = globalThis\.__dshPurgeHungPrompt\?\.captureSections/);
  const first88 = applyReplacementsToText(first87.text, patch(88));
  assert.equal(first88.changed, true);
  assert.match(first88.text, /dshPurgeRepair\(transformed\.sections, true\) \/\* \[dsh-purge-88\] \*\//);
  const first58 = applyReplacementsToText(RC2_STORE, patch(58));
  assert.equal(first58.changed, true);
  assert.ok(first58.text.includes("[dsh-purge] omit empty rewind markers from derived history"));

  for (const [text, id] of [[first55.text, 55], [first87.text, 87], [first88.text, 88], [first58.text, 58]]) {
    assert.equal(applyReplacementsToText(text, patch(id)).changed, false, `#${id} must be idempotent`);
  }

  // The rc.2 serializer still has the old whole-text branch, but the native
  // named-section projection owns it in 0.3. #72 must not rewrite or stall.
  const deepseek = applyReplacementsToText(RC2_DEEPSEEK, patch(72));
  assert.equal(deepseek.changed, false);
  assert.equal(deepseek.text, RC2_DEEPSEEK);

  fs.writeFileSync(host.files.prompt, first88.text);
  fs.writeFileSync(host.files.store, first58.text);
  const after = await patchStatusDetail(host.base, selected, options);
  for (const id of [55, 58, 87, 88]) assert.equal(after.status[id], "applied", `#${id}`);
  assert.equal(after.status[72], "na");
  const drift = await patchDrift(host.base, selected, options);
  for (const bucket of ["drifted", "optionalDrift", "missing", "chained"]) assert.deepEqual(drift[bucket], [], bucket);
});

test("0.3.0-rc.2 derived history drops only empty runtime rewind markers", (t) => {
  const host = makeHost();
  t.after(host.close);
  const patched = applyReplacementsToText(RC2_STORE, patch(58));
  assert.equal(patched.changed, true);
  const Rc2DerivedMessages = new Function(`${patched.text}\nreturn Rc2DerivedMessages;`)();
  const session = new Rc2DerivedMessages();
  session.log = [
    { seq: 0, data: { role: "user", id: "rewind-1", content: [] } },
    { seq: 1, data: { role: "user", id: "rewind-real-question", content: [{ type: "text", text: "keep" }] } },
    { seq: 2, data: { role: "user", id: "ordinary-empty", content: [] } },
  ];
  session.surface = { nodes: [0, 1, 2], contentGeneration: 1 };
  assert.deepEqual(session.deriveMessages().map((message) => message.id), ["rewind-real-question", "ordinary-empty"]);
  assert.deepEqual(session.deriveMessages().map((message) => message.id), ["rewind-real-question", "ordinary-empty"]);
  session.log.push({ seq: 3, data: { role: "user", id: "rewind-2", content: [] } });
  session.surface.nodes = [0, 1, 2, 3];
  assert.deepEqual(session.deriveMessages().map((message) => message.id), ["rewind-real-question", "ordinary-empty"]);
});

test("uninspected host versions do not borrow the rc.2 module mapping", (t) => {
  const host = makeHost("0.3.0-rc.99");
  t.after(host.close);
  const targets = targetFiles(host.base, host.home);
  assert.deepEqual(targets["prompt-update"], [host.files.loop]);
  assert.deepEqual(targets["derived-session"], [host.files.session]);
});
