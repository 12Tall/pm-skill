#!/usr/bin/env node

import { constants as fsConstants } from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import path from 'node:path';
import { createImprovementPreview } from '../src/improvement-preview.js';
import { sameFileIdentity } from '../src/file-identity.js';

const MAXIMUM_BYTES = 262144;
const HELP = `Usage:
  node scripts/improvement-preview.js --input /absolute/input.json --format markdown
  node scripts/improvement-preview.js --input /absolute/input.json --format json
  node scripts/improvement-preview.js --help
`;

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  throw cliError('INVALID_ARGUMENT', message);
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === '--help') return { help: true };
  if (argv.includes('--help')) invalid('The help option must be used alone.');
  let input;
  let format;
  for (let index = 0; index < argv.length; index += 2) {
    const option = argv[index];
    const value = argv[index + 1];
    if (value === undefined) invalid('Both --input and --format are required.');
    if (option === '--input') {
      if (input !== undefined) invalid('--input must be supplied exactly once.');
      input = value;
    } else if (option === '--format') {
      if (format !== undefined) invalid('--format must be supplied exactly once.');
      format = value;
    } else {
      invalid('Only --input and --format are supported.');
    }
  }
  if (input === undefined || format === undefined) invalid('Both --input and --format are required.');
  if (format !== 'markdown' && format !== 'json') invalid('--format must be markdown or json.');
  if (!path.isAbsolute(input) || path.normalize(input) !== input || path.resolve(input) !== input) {
    invalid('--input must be a normalized absolute path.');
  }
  return { help: false, input, format };
}

async function readBoundedRegularFile(filePath) {
  let initial;
  try {
    initial = await lstat(filePath);
  } catch {
    throw cliError('IO_ERROR', 'The input file could not be inspected.');
  }
  if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink !== 1) {
    invalid('The input must be a regular file that is neither a terminal symlink nor a hard link.');
  }
  if (initial.size > MAXIMUM_BYTES) invalid('The input file exceeds 262144 bytes.');

  let handle;
  try {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    handle = await open(filePath, fsConstants.O_RDONLY | noFollow);
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || !sameFileIdentity(opened, initial)) {
      invalid('The input file changed or is not an allowed regular file.');
    }
    const buffer = Buffer.alloc(MAXIMUM_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAXIMUM_BYTES) invalid('The input file exceeds 262144 bytes.');
    const final = await handle.stat();
    if (!final.isFile() || final.nlink !== 1 || !sameFileIdentity(final, opened) || final.size !== offset) {
      invalid('The input file changed while it was being read.');
    }
    return buffer.subarray(0, offset);
  } catch (error) {
    if (error && error.code === 'INVALID_ARGUMENT') throw error;
    throw cliError('IO_ERROR', 'The input file could not be read.');
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // The read result or prior error remains authoritative.
      }
    }
  }
}

function decodeJson(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    invalid('The input must not start with a UTF-8 BOM.');
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    invalid('The input must be valid UTF-8.');
  }
  try {
    return JSON.parse(text);
  } catch {
    invalid('The input must contain valid JSON.');
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  const bytes = await readBoundedRegularFile(options.input);
  const preview = createImprovementPreview(decodeJson(bytes));
  const output = options.format === 'json' ? `${JSON.stringify(preview)}\n` : preview.markdown;
  process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
}

try {
  await main();
} catch (error) {
  const code = typeof error?.code === 'string' ? error.code : 'INVALID_ARGUMENT';
  const supportedCode = code === 'INVALID_ARGUMENT' || code === 'NOT_ACCEPTED' || code === 'IO_ERROR'
    ? code
    : 'INVALID_ARGUMENT';
  const message = typeof error?.message === 'string' && error.message.length > 0
    ? error.message
    : 'The command failed.';
  process.stderr.write(`${JSON.stringify({ error: { code: supportedCode, message } })}\n`);
  process.exitCode = 1;
}
