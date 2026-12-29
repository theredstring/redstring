# Recording a change to the .redstring format

Every change to what a `.redstring` file can hold gets one record in
[`src/formats/formatChanges.js`](../../src/formats/formatChanges.js). The record
is what makes the field known to this build, what lets older builds keep it, and
what the tests load an old file against.

## What a file says about itself

From format-tracking (Redstring 1.1) on, every file's `metadata` carries:

| Field | Means |
|-------|-------|
| `features` | Ids of the records whose fields appear in this file, e.g. `["v4-dataset", "node-size", "formats-and-labels"]` |
| `formatRevision` | The newest record the writing build knew (an integer, the record's `revision`) |
| `minReaderVersion` | The oldest format version that can open this file. A build below it refuses; any build at or above it opens the file, whatever `format` says |

`format` / `metadata.version` is still written. It changes only with a breaking
change, and then only the major (4.1.0 → 5.0.0).

## What a reader does

1. **Gate.** If the file has `minReaderVersion`, that alone decides: at or below
   this build's version, open it; above, refuse with "Please update Redstring".
   A file without one (anything written before 1.1) goes by its version: a newer
   major is refused, a newer minor is read.
2. **Restore.** A record's top-level key that an older build banked into an
   entity's `_preserved` bag is moved back up (unless the file's writer already
   knew the record, in which case the banked copy is stale and is dropped).
3. **Quarantine.** Top-level keys this build doesn't know, on the root, a Thing,
   a web, a group, a node or a connection, go into that entity's
   `_preserved[version]` and are written back out untouched.
4. **Record migrations.** Each record with a `migrate` newer than the file's
   `formatRevision` runs, in order.
5. **Notice.** Features in `metadata.features` this build doesn't know are
   returned as `formatNotice.unknownFeatures`, kept in the root bag
   (`_preserved.newerFeatures`) so the next save still lists them, and announced
   once per session ("Made With a Newer Redstring").

## Adding a field

1. **Put it at the top level of its entity.** A Thing's field goes on the
   prototype object, a node's on the instance, and so on, not inside
   `redstring:visualProperties`, `metadata` or `userInterface`. Those blocks are
   rebuilt from store fields on every save, so a build that doesn't know a key
   inside them drops it. Only top-level keys are banked into `_preserved`.
2. **Write and read it** in `src/formats/redstringFormat.js` (export only when
   set, like the fields around it). No change to the known-key lists in
   `migrations.js`: the record does that.
3. **Append a record** to `FORMAT_CHANGES`:

   ```js
   {
     revision: 16,                 // previous + 1, no gaps
     id: 'text-views',             // kebab-case, never renamed
     date: '2027-01-05',           // the day it merged
     release: '1.1.0',             // the app release it first ships in
     version: '4.1.0',             // unchanged unless breaking (see below)
     summary: 'A node can show as text (redstring:view on an instance).',
     fields: [{ on: 'instance', key: 'redstring:view' }],
     fixture: 'text-views.redstring'
   }
   ```

   `on` is one of `root`, `prototype`, `graph`, `group`, `instance`, `edge`.
   Use `inside: '<block>'` only to describe an existing nested field honestly.
4. **Add a sample** to `test/fixtures/format-changes/samples.js` (a store state
   that uses the field), then write its file:

   ```sh
   npm run format:fixture -- text-views
   ```

   The file is frozen from then on: later builds are tested against it.
5. **Run** `npx vitest run test/formats`. `formatChanges.test.js` checks that the
   sample opens, uses the feature, keeps it through a save, and comes back whole
   after a save in a build that predates it.

## A change that needs converting old files

Give the record a `migrate(doc, { now })`: pure, synchronous, JSON in and JSON
out, and **idempotent** (a file an older build re-saved can reach it twice; the
test runs it twice on the sample and expects the same result). It runs on files
whose `formatRevision` is below the record's.

## A breaking change

Something an older build of the same major would misread, not just miss. Set
`breaking: true`, move `version` to the next major (`5.0.0`), add a step to
`MIGRATIONS` in `migrations.js`, and set `minReader: '5.0.0'` on the record so
files that use it say older builds can't open them. Files that don't use the
breaking feature still say `4.0.0` and stay readable by every 4.x build.
`CURRENT_FORMAT_VERSION` follows the newest record; never edit it by hand.

## Merging two branches that both add a record

Both will have taken the same next `revision`. Keep both records, renumber the
later-merged one, and keep the list in date order. The fixture names don't
change.

## Known limits

- Builds before 1.1 rebuild groups, `metadata` and `userInterface` from store
  fields, so they drop group fields and nested keys they don't know. From 1.1 on,
  groups are banked like everything else.
- Builds before 1.1 don't write `features`, `formatRevision` or
  `minReaderVersion`; a file they saved is read by its version and its contents.
- The backfilled samples (revisions 1 to 14) were written by today's exporter in
  the shape those builds wrote, not by the old builds themselves.
