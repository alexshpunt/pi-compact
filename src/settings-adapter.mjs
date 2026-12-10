// Settings adapter for Herdr Settings (Pierdr settings service contract v1, docs/settings-service in the pierdr
// repository). The host runs this file with plain Node, so it imports nothing: it is the same two files `config.ts` reads.
//
//   global   <agent dir>/extensions/session-surgery.json
//   project  <project>/.pi/session-surgery.json   (read by the extension only when the project is trusted)
//
// The project value wins over the global one, per key. `autoAfterCompaction` is read on session start;
// changes apply after reload or in a new session. `config.ts` throws on a value it does not accept and the
// extension then skips automatic surgery for the session, so this adapter refuses to edit such a file and says why.
import path from "node:path";

const SCOPES = ["global", "project"];
const validLevels = value => Array.isArray(value) && value.every((level, index) =>
  Number.isInteger(level) && level > 0 && level < 100 && (index === 0 || level > value[index - 1]));
const parseLevels = value => Array.isArray(value) && value.every(level => typeof level === "string" && /^[1-9]\d?$/.test(level))
  ? value.map(Number) : null;

const ROWS = [
  { id: "autoAfterCompaction", label: "Rebuild the session after compaction", type: "boolean", default: true, scopes: SCOPES, reload: "reload",
    description: "After Pi compacts a session, remove invisible older history from the saved file so long sessions stay small.",
    valid: value => typeof value === "boolean" },
  { id: "contextWarningLevels", label: "Context warning levels", type: "list", separator: "comma", default: ["20", "40", "60", "80", "85", "90", "95"], scopes: SCOPES, reload: "reload",
    description: "Whole percentages in ascending order from 1 to 99. Leave empty to turn off notices.",
    valid: validLevels, encode: value => value.map(String), decode: parseLevels },
];

const schema = {
  version: 1,
  extension: { id: "pi-compact", title: "Compact", description: "Manage compaction and session trimming.", icon: "layers", storage: "session-surgery.json" },
  scopes: SCOPES,
  sections: [{ id: "automatic", title: "Automatic surgery", rows: ROWS.map(({ valid, encode, decode, ...row }) => row) }],
};

const store = (ctx, scope) => new ctx.JsonStore(scope === "global"
  ? path.join(ctx.agentDir, "extensions", "session-surgery.json")
  : path.join(ctx.projectRoot, ".pi", "session-surgery.json"));

/** A file the extension would refuse (`config.ts` throws) must not be edited blindly. */
function checkStored(ctx, object) {
  const bad = ROWS.filter(row => row.id in object && !row.valid(object[row.id])).map(row => row.id);
  if (bad.length) throw new ctx.SettingsError("STORE_INVALID", "Session Surgery cannot use its saved settings; fix or delete them first. Nothing was changed.", { rowIds: bad });
}

export const adapter = {
  contract: 1,
  schema: () => schema,

  async read(ctx, scope) {
    const mine = await store(ctx, scope).read();
    checkStored(ctx, mine.object);
    const global = scope === "project" ? await store(ctx, "global").read() : mine;
    /** @type {Record<string, {value: unknown, origin: string, overridden: boolean}>} */
    const values = {};
    for (const row of ROWS) {
      if (row.id in mine.object) values[row.id] = { value: row.encode ? row.encode(mine.object[row.id]) : mine.object[row.id], origin: scope, overridden: true };
      else if (scope === "project" && row.id in global.object && row.valid(global.object[row.id])) values[row.id] = { value: row.encode ? row.encode(global.object[row.id]) : global.object[row.id], origin: "global", overridden: false };
      else values[row.id] = { value: row.default, origin: "default", overridden: false };
    }
    return { revision: mine.revision, values };
  },

  async set(ctx, { rowId, scope, value, expectedRevision }) {
    const row = ROWS.find(candidate => candidate.id === rowId);
    const stored = row.decode ? row.decode(value) : value;
    if (!row.valid(stored)) throw new ctx.SettingsError("INVALID_VALUE", `Invalid value for ${rowId}.`, { rowId, reason: rowId === "contextWarningLevels" ? "Use distinct whole percentages from 1 to 99 in ascending order." : "rejected by Session Surgery" });
    const { revision } = await store(ctx, scope).update(expectedRevision, object => { checkStored(ctx, object); object[rowId] = stored; });
    return { revision };
  },

  async reset(ctx, { rowId, scope, expectedRevision }) {
    const { revision } = await store(ctx, scope).update(expectedRevision, object => { delete object[rowId]; });
    return { revision };
  },

  async resetSection(ctx, { scope, expectedRevision }) {
    const { revision } = await store(ctx, scope).update(expectedRevision, object => { for (const row of ROWS) delete object[row.id]; });
    return { revision };
  },
};

export default adapter;
