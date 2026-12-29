// .redstring files handed to the desktop app: by the OS (double-click, Open
// With) or by a drop onto the window. Main checks that the path names a real
// universe file and approves it for file IPC; the renderer reads it and treats
// its contents as untrusted, as it does every universe.

const path = require('node:path');
const fs = require('node:fs/promises');

const MAX_PATH_LENGTH = 4096;

const isUniverseFilePath = (value) => typeof value === 'string'
  && value.length <= MAX_PATH_LENGTH
  && path.isAbsolute(value)
  && /\.redstring$/i.test(value);

/** Windows and Linux pass the file as a command-line argument. */
const universeFilesFromArgv = (argv) => (Array.isArray(argv) ? argv.filter(isUniverseFilePath) : []);

/**
 * The file's real path, or null unless it is a regular .redstring file. The
 * real path has to pass too: a link named notes.redstring that points at
 * ~/.ssh/id_rsa must not get that file approved.
 */
const resolveUniverseFile = async (value) => {
  if (!isUniverseFilePath(value)) return null;
  try {
    const real = await fs.realpath(value);
    if (!isUniverseFilePath(real)) return null;
    return (await fs.stat(real)).isFile() ? real : null;
  } catch {
    return null;
  }
};

module.exports = { isUniverseFilePath, universeFilesFromArgv, resolveUniverseFile };
