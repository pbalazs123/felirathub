// Serves SuperSubtitles files at /subfile/<token>.srt: downloads them from feliratok.eu only,
// takes the right episode out of ZIP/RAR season packs (in memory), and converts the text to UTF-8
// (most Hungarian subtitles there are Windows-1250, which players show as garbage).

const JSZip = require('jszip');
const { createExtractorFromData } = require('node-unrar-js');
const net = require('./net');
const settings = require('./settings');
const { createCache } = require('./cache');
const { isNotFoundPage, markMissing, readDownloadUrl } = require('./sources/supersubtitles');
const { describeRelease } = require('./release');
const { toUtf8 } = require('./text');

const HOUR = 60 * 60 * 1000;
const SUBTITLE_FILE = /\.(srt|ass|ssa|vtt|sub)$/i;

const files = createCache('subtitle-files', { label: 'Subtitle files', maxBytes: 32 * 1024 * 1024, persist: true });
// Kept for an hour so the next episode of a season pack doesn't download the archive again.
const archives = createCache('season-packs', { label: 'Season-pack archives', maxBytes: 64 * 1024 * 1024 });

// An error with the HTTP status to answer with.
function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

function linkFor({ url, season, episode }) {
  const token = Buffer.from(JSON.stringify({ u: url, s: season ?? null, e: episode ?? null })).toString('base64url');
  return `/subfile/${token}.srt`;
}

function episodeNumber(value) {
  const number = Number(value ?? NaN);
  return Number.isInteger(number) && number > 0 && number < 10000 ? number : null;
}

// Links come from the request, so only feliratok.eu subtitle downloads are accepted; otherwise
// anyone could make the server fetch arbitrary URLs. ("originalUrl" tokens are from SuperSubtitles 1.x.)
function readLink(token) {
  let data = null;
  try {
    data = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    // not one of our links
  }
  const url = readDownloadUrl(data?.u ?? data?.originalUrl);
  if (!url) throw failure(400, 'Not a SuperSubtitles link');
  return { url, season: episodeNumber(data.s ?? data.season), episode: episodeNumber(data.e ?? data.episode) };
}

function kindOf(buffer) {
  if (buffer.length > 3 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) return 'zip';
  if (buffer.subarray(0, 6).toString('latin1') === 'Rar!\x1a\x07') return 'rar';
  return 'text';
}

// The subtitle file for the wanted episode ("S02E05", "2x05"), or the only one there is. Names that
// say less ("Episode 5", "05", "205") count when exactly one file fits. Null when the episode isn't
// there: a subtitle of another episode would be worse than none.
function chooseFile(names, season, episode) {
  const subtitles = names.filter((name) => SUBTITLE_FILE.test(name));
  if (subtitles.length <= 1) return subtitles[0] ?? null;
  if (season && episode) {
    const s = Number(season);
    const e = Number(episode);
    const patterns = [
      new RegExp(`s0*${s}[ ._-]?e0*${e}(?!\\d)`, 'i'),
      new RegExp(`(?<!\\d)0*${s}x0*${e}(?!\\d)`, 'i')
    ];
    const match = subtitles.find((name) => patterns.some((pattern) => pattern.test(name)));
    if (match) return match;

    const unclear = subtitles.map((name) => ({ name, base: name.split('/').pop(), release: describeRelease(name) }))
      .filter(({ release }) => release.episode === null && (release.season === null || release.season === s));
    const weakPatterns = [
      new RegExp(`(?<![a-z0-9])e(?:p(?:isode)?)?[ ._-]*0*${e}(?!\\d)`, 'i'),
      new RegExp(`(?<![a-z0-9])0*${e}(?![a-z0-9])`, 'i'),
      new RegExp(`(?<![a-z0-9])0*${s}${String(e).padStart(2, '0')}(?![a-z0-9])`, 'i')
    ];
    for (const pattern of weakPatterns) {
      const fits = unclear.filter(({ base }) => pattern.test(base));
      if (fits.length === 1) return fits[0].name;
    }
    return null;
  }
  return subtitles[0];
}

// Reads one ZIP entry, giving up as soon as it unpacks to more than the limit (zip bombs).
function readZipEntry(entry, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const stream = entry.internalStream('uint8array');
    stream
      .on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          stream.pause();
          reject(new Error(`Subtitle unpacks to more than ${maxBytes} bytes`));
          return;
        }
        chunks.push(Buffer.from(chunk));
      })
      .on('error', reject)
      .on('end', () => resolve(Buffer.concat(chunks)))
      .resume();
  });
}

async function fromZip(buffer, season, episode) {
  const zip = await JSZip.loadAsync(buffer);
  const name = chooseFile(Object.keys(zip.files).filter((n) => !zip.files[n].dir), season, episode);
  if (!name) throw failure(404, 'No subtitle for this episode in the ZIP');
  return readZipEntry(zip.file(name), settings.subtitleMaxBytes);
}

async function fromRar(buffer, season, episode) {
  const data = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  const extractor = await createExtractorFromData({ data });
  const headers = [...extractor.getFileList().fileHeaders];
  const name = chooseFile(headers.map((header) => header.name), season, episode);
  if (!name) throw failure(404, 'No subtitle for this episode in the RAR');
  const size = headers.find((header) => header.name === name).unpSize;
  if (size > settings.subtitleMaxBytes) throw new Error(`Subtitle unpacks to ${size} bytes`); // RAR bombs
  const [file] = [...extractor.extract({ files: [name] }).files];
  if (!file?.extraction) throw new Error('Could not extract the subtitle from the RAR');
  return Buffer.from(file.extraction);
}

// At most ARCHIVE_EXTRACT_CONCURRENCY extractions at a time (they use memory and CPU).
let running = 0;
const waiting = [];
async function limited(task) {
  if (running >= settings.extractConcurrency) await new Promise((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await task();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

function download(url) {
  return archives.getOrLoad(url, () => net.getBuffer(url, { maxBytes: settings.downloadMaxBytes }), (buffer) =>
    kindOf(buffer) === 'text' ? 0 : HOUR
  );
}

// The site can answer with a page (e.g. during maintenance) instead of the subtitle; it must not be
// sent to players or cached as one.
function isWebPage(buffer) {
  return /^(?:\xef\xbb\xbf)?\s*<(?:!doctype|html|head|body)\b/i.test(buffer.subarray(0, 512).toString('latin1'));
}

// A downloaded file (subtitle, ZIP or RAR) -> the subtitle for the episode, as UTF-8.
async function subtitleFrom(buffer, { season, episode } = {}) {
  const kind = kindOf(buffer);
  const subtitle =
    kind === 'zip' ? await limited(() => fromZip(buffer, season, episode))
    : kind === 'rar' ? await limited(() => fromRar(buffer, season, episode))
    : buffer;
  if (subtitle.length > settings.subtitleMaxBytes) throw new Error(`Subtitle too large (${subtitle.length} bytes)`);
  if (isWebPage(subtitle)) throw new Error('Got a web page instead of a subtitle');
  const text = toUtf8(subtitle);
  if (!text.toString('utf8').trim()) throw new Error('The subtitle is empty');
  return text;
}

function getFile(link) {
  return files.getOrLoad(
    // "2": files cached before the checks for the right episode and for web pages are not used any more.
    JSON.stringify([2, link.url, link.season, link.episode]),
    async () => {
      const buffer = await download(link.url);
      if (isNotFoundPage(buffer)) {
        markMissing(link.url);
        throw failure(404, 'The subtitle was deleted from feliratok.eu');
      }
      return subtitleFrom(buffer, link);
    },
    24 * HOUR
  );
}

module.exports = { linkFor, readLink, getFile, subtitleFrom };
