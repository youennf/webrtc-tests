// Minimal progressive WebM (Matroska) demuxer + WebCodecs config helpers.
// Supports: known/unknown-size Segment & Cluster, SimpleBlock, BlockGroup/Block (no lacing).
'use strict';

const WEBM_ID = {
    EBML: 0x1A45DFA3,
    Segment: 0x18538067,
    SeekHead: 0x114D9B74,
    Info: 0x1549A966,
    TimecodeScale: 0x2AD7B1,
    Duration: 0x4489,
    Tracks: 0x1654AE6B,
    TrackEntry: 0xAE,
    TrackNumber: 0xD7,
    TrackType: 0x83,
    CodecID: 0x86,
    CodecPrivate: 0x63A2,
    DefaultDuration: 0x23E383,
    Video: 0xE0,
    PixelWidth: 0xB0,
    PixelHeight: 0xBA,
    DisplayWidth: 0x54B0,
    DisplayHeight: 0x54BA,
    Colour: 0x55B0,
    MatrixCoefficients: 0x55B1,
    BitsPerChannel: 0x55B2,
    ChromaSitingHorz: 0x55B7,
    ChromaSitingVert: 0x55B8,
    Range: 0x55B9,
    TransferCharacteristics: 0x55BA,
    Primaries: 0x55BB,
    MaxCLL: 0x55BC,
    MaxFALL: 0x55BD,
    MasteringMetadata: 0x55D0,
    LuminanceMax: 0x55D9,
    LuminanceMin: 0x55DA,
    Cluster: 0x1F43B675,
    Timecode: 0xE7,
    SimpleBlock: 0xA3,
    BlockGroup: 0xA0,
    Block: 0xA1,
    ReferenceBlock: 0xFB,
    Cues: 0x1C53BB6B,
    Tags: 0x1254C367,
    Chapters: 0x1043A770,
    Attachments: 0x1941A469,
};

const WEBM_MASTER_IDS = new Set([
    WEBM_ID.Segment, WEBM_ID.Info, WEBM_ID.Tracks, WEBM_ID.TrackEntry, WEBM_ID.Video,
    WEBM_ID.Colour, WEBM_ID.MasteringMetadata, WEBM_ID.Cluster, WEBM_ID.BlockGroup,
]);

// Level-1 elements: seeing one of them terminates an unknown-size Cluster.
const WEBM_LEVEL1_IDS = new Set([
    WEBM_ID.SeekHead, WEBM_ID.Info, WEBM_ID.Tracks, WEBM_ID.Cluster, WEBM_ID.Cues,
    WEBM_ID.Tags, WEBM_ID.Chapters, WEBM_ID.Attachments,
]);

const WEBM_LEAF_IDS = new Set([
    WEBM_ID.TimecodeScale, WEBM_ID.Duration, WEBM_ID.TrackNumber, WEBM_ID.TrackType, WEBM_ID.CodecID,
    WEBM_ID.CodecPrivate, WEBM_ID.DefaultDuration, WEBM_ID.PixelWidth, WEBM_ID.PixelHeight,
    WEBM_ID.DisplayWidth, WEBM_ID.DisplayHeight, WEBM_ID.MatrixCoefficients, WEBM_ID.BitsPerChannel,
    WEBM_ID.ChromaSitingHorz, WEBM_ID.ChromaSitingVert, WEBM_ID.Range, WEBM_ID.TransferCharacteristics,
    WEBM_ID.Primaries, WEBM_ID.MaxCLL, WEBM_ID.MaxFALL, WEBM_ID.LuminanceMax, WEBM_ID.LuminanceMin,
    WEBM_ID.Timecode, WEBM_ID.SimpleBlock, WEBM_ID.Block, WEBM_ID.ReferenceBlock,
]);

function webmReadVint(buf, p, end, keepMarker) {
    if (p >= end)
        return null;
    const first = buf[p];
    if (!first)
        throw new Error(`Invalid EBML vint at offset ${p}`);
    const len = Math.clz32(first) - 23;
    if (p + len > end)
        return null;
    const mask = 0xFF >> len;
    let value = keepMarker ? first : (first & mask);
    let allOnes = (first & mask) === mask;
    for (let i = 1; i < len; ++i) {
        value = value * 256 + buf[p + i];
        if (buf[p + i] !== 0xFF)
            allOnes = false;
    }
    return { value, len, unknown: !keepMarker && allOnes };
}

function webmReadUint(data) {
    let value = 0;
    for (const b of data)
        value = value * 256 + b;
    return value;
}

function webmReadFloat(data) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (data.byteLength === 4)
        return view.getFloat32(0);
    if (data.byteLength === 8)
        return view.getFloat64(0);
    return 0;
}

function webmReadString(data) {
    return new TextDecoder().decode(data).replace(/\0+$/, '');
}

class WebMDemuxer {
    constructor({ onTracks, onBlock, log }) {
        this.onTracks = onTracks;
        this.onBlock = onBlock;
        this.log = log || (() => {});
        this.buf = new Uint8Array(1 << 20);
        this.length = 0;
        this.pos = 0;
        this.stack = [];
        this.timecodeScale = 1000000;
        this.duration = undefined;
        this.tracks = [];
        this.trackByNumber = new Map();
        this.currentTrack = null;
        this.currentGroup = null;
        this.clusterTimecode = 0;
        this.warnedLacing = false;
    }

    reserve(size) {
        if (size <= this.buf.length)
            return;
        // Samples already emitted keep referencing the old buffer, which stays valid.
        const buf = new Uint8Array(size);
        buf.set(this.buf.subarray(0, this.length));
        this.buf = buf;
    }

    append(chunk) {
        if (this.length + chunk.byteLength > this.buf.length)
            this.reserve(Math.max(this.buf.length * 2, this.length + chunk.byteLength));
        this.buf.set(chunk, this.length);
        this.length += chunk.byteLength;
        this.parse();
    }

    end() {
        while (this.stack.length)
            this.endMaster(this.stack.pop());
    }

    parse() {
        for (;;) {
            while (this.stack.length && this.pos >= this.stack[this.stack.length - 1].end)
                this.endMaster(this.stack.pop());
            if (this.pos >= this.length)
                return;

            const idVint = webmReadVint(this.buf, this.pos, this.length, true);
            if (!idVint)
                return;
            const sizeVint = webmReadVint(this.buf, this.pos + idVint.len, this.length, false);
            if (!sizeVint)
                return;

            const id = idVint.value;
            const dataStart = this.pos + idVint.len + sizeVint.len;

            if (WEBM_LEVEL1_IDS.has(id)) {
                while (this.stack.length && this.stack[this.stack.length - 1].id === WEBM_ID.Cluster && this.stack[this.stack.length - 1].end === Infinity)
                    this.endMaster(this.stack.pop());
            }

            if (WEBM_MASTER_IDS.has(id)) {
                this.stack.push({ id, end: sizeVint.unknown ? Infinity : dataStart + sizeVint.value });
                this.startMaster(id);
                this.pos = dataStart;
                continue;
            }

            if (sizeVint.unknown)
                throw new Error(`Unknown-size non-master element 0x${id.toString(16)} at offset ${this.pos}`);

            const dataEnd = dataStart + sizeVint.value;
            if (!WEBM_LEAF_IDS.has(id)) {
                // Skip without needing the bytes to be there yet.
                this.pos = dataEnd;
                continue;
            }
            if (dataEnd > this.length)
                return;
            this.handleLeaf(id, this.buf.subarray(dataStart, dataEnd));
            this.pos = dataEnd;
        }
    }

    startMaster(id) {
        switch (id) {
        case WEBM_ID.TrackEntry:
            this.currentTrack = { video: {}, colour: {}, mastering: {} };
            break;
        case WEBM_ID.BlockGroup:
            this.currentGroup = { data: null, hasReference: false };
            break;
        case WEBM_ID.Cluster:
            this.clusterTimecode = 0;
            break;
        }
    }

    endMaster({ id }) {
        switch (id) {
        case WEBM_ID.TrackEntry:
            if (this.currentTrack) {
                this.tracks.push(this.currentTrack);
                this.trackByNumber.set(this.currentTrack.number, this.currentTrack);
            }
            this.currentTrack = null;
            break;
        case WEBM_ID.Tracks:
            this.onTracks?.(this.tracks, this);
            break;
        case WEBM_ID.BlockGroup:
            if (this.currentGroup?.data)
                this.handleBlock(this.currentGroup.data, !this.currentGroup.hasReference, false);
            this.currentGroup = null;
            break;
        }
    }

    handleLeaf(id, data) {
        const track = this.currentTrack;
        switch (id) {
        case WEBM_ID.TimecodeScale: this.timecodeScale = webmReadUint(data); break;
        case WEBM_ID.Duration: this.duration = webmReadFloat(data); break;
        case WEBM_ID.Timecode: this.clusterTimecode = webmReadUint(data); break;
        case WEBM_ID.SimpleBlock: this.handleBlock(data, false, true); break;
        case WEBM_ID.Block: if (this.currentGroup) this.currentGroup.data = data; break;
        case WEBM_ID.ReferenceBlock: if (this.currentGroup) this.currentGroup.hasReference = true; break;
        }
        if (!track)
            return;
        switch (id) {
        case WEBM_ID.TrackNumber: track.number = webmReadUint(data); break;
        case WEBM_ID.TrackType: track.type = webmReadUint(data); break;
        case WEBM_ID.CodecID: track.codecId = webmReadString(data); break;
        case WEBM_ID.CodecPrivate: track.codecPrivate = data.slice(); break;
        case WEBM_ID.DefaultDuration: track.defaultDuration = webmReadUint(data); break;
        case WEBM_ID.PixelWidth: track.video.pixelWidth = webmReadUint(data); break;
        case WEBM_ID.PixelHeight: track.video.pixelHeight = webmReadUint(data); break;
        case WEBM_ID.DisplayWidth: track.video.displayWidth = webmReadUint(data); break;
        case WEBM_ID.DisplayHeight: track.video.displayHeight = webmReadUint(data); break;
        case WEBM_ID.MatrixCoefficients: track.colour.matrix = webmReadUint(data); break;
        case WEBM_ID.BitsPerChannel: track.colour.bitsPerChannel = webmReadUint(data); break;
        case WEBM_ID.ChromaSitingHorz: track.colour.chromaSitingHorz = webmReadUint(data); break;
        case WEBM_ID.ChromaSitingVert: track.colour.chromaSitingVert = webmReadUint(data); break;
        case WEBM_ID.Range: track.colour.range = webmReadUint(data); break;
        case WEBM_ID.TransferCharacteristics: track.colour.transfer = webmReadUint(data); break;
        case WEBM_ID.Primaries: track.colour.primaries = webmReadUint(data); break;
        case WEBM_ID.MaxCLL: track.colour.maxCLL = webmReadUint(data); break;
        case WEBM_ID.MaxFALL: track.colour.maxFALL = webmReadUint(data); break;
        case WEBM_ID.LuminanceMax: track.mastering.luminanceMax = webmReadFloat(data); break;
        case WEBM_ID.LuminanceMin: track.mastering.luminanceMin = webmReadFloat(data); break;
        }
    }

    handleBlock(data, isKeyFromGroup, isSimpleBlock) {
        const trackVint = webmReadVint(data, 0, data.length, false);
        if (!trackVint || trackVint.len + 3 > data.length)
            return;
        const track = this.trackByNumber.get(trackVint.value);
        if (!track)
            return;
        const p = trackVint.len;
        const relativeTimecode = (data[p] << 24 >> 16) | data[p + 1]; // signed int16
        const flags = data[p + 2];
        const lacing = (flags >> 1) & 3;
        if (lacing) {
            if (!this.warnedLacing)
                this.log(`Warning: laced blocks are not supported (track ${track.number}), skipping them`);
            this.warnedLacing = true;
            return;
        }
        const key = isSimpleBlock ? !!(flags & 0x80) : isKeyFromGroup;
        const timestamp = Math.round((this.clusterTimecode + relativeTimecode) * this.timecodeScale / 1000);
        this.onBlock?.(track, { timestamp, key, data: data.subarray(p + 3) });
    }
}

// ---------- Codec helpers ----------

class BitReader {
    constructor(data) { this.data = data; this.bit = 0; }
    read(n) {
        let value = 0;
        for (let i = 0; i < n; ++i) {
            const byte = this.data[this.bit >> 3];
            if (byte === undefined)
                throw new Error('BitReader overflow');
            value = (value << 1) | ((byte >> (7 - (this.bit & 7))) & 1);
            ++this.bit;
        }
        return value;
    }
}

// VP9 uncompressed header (enough to get profile / bit depth / subsampling / size of a key frame).
function parseVP9FrameHeader(data) {
    try {
        const br = new BitReader(data);
        if (br.read(2) !== 2)
            return null;
        const low = br.read(1);
        const high = br.read(1);
        const profile = (high << 1) | low;
        if (profile === 3)
            br.read(1);
        if (br.read(1))
            return { profile, showExistingFrame: true };
        const frameType = br.read(1);
        br.read(1); // show_frame
        br.read(1); // error_resilient_mode
        if (frameType !== 0)
            return { profile, key: false };
        if (br.read(8) !== 0x49 || br.read(8) !== 0x83 || br.read(8) !== 0x42)
            return null;
        let bitDepth = 8;
        if (profile >= 2)
            bitDepth = br.read(1) ? 12 : 10;
        const colorSpace = br.read(3);
        let colorRange = 1, subsamplingX = 1, subsamplingY = 1;
        if (colorSpace !== 7) {
            colorRange = br.read(1);
            if (profile === 1 || profile === 3) {
                subsamplingX = br.read(1);
                subsamplingY = br.read(1);
                br.read(1);
            }
        } else if (profile === 1 || profile === 3) {
            subsamplingX = subsamplingY = 0;
            br.read(1);
        }
        const width = br.read(16) + 1;
        const height = br.read(16) + 1;
        return { profile, key: true, bitDepth, colorSpace, colorRange, subsamplingX, subsamplingY, width, height };
    } catch {
        return null;
    }
}

function vp9Level(width, height, fps) {
    const picture = width * height;
    const rate = picture * fps;
    const levels = [
        [10, 36864, 829440], [11, 73728, 2764800], [20, 122880, 4608000], [21, 245760, 9216000],
        [30, 552960, 20736000], [31, 983040, 36864000], [40, 2228224, 83558400], [41, 2228224, 160432128],
        [50, 8912896, 311951360], [51, 8912896, 588251136], [52, 8912896, 1176502272],
        [60, 35651584, 1176502272], [61, 35651584, 2353004544], [62, 35651584, 4706009088],
    ];
    for (const [level, maxPicture, maxRate] of levels) {
        if (picture <= maxPicture && rate <= maxRate)
            return level;
    }
    return 62;
}

const WEBM_PRIMARIES = { 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020', 12: 'smpte432' };
const WEBM_TRANSFER = { 1: 'bt709', 6: 'smpte170m', 8: 'linear', 13: 'iec61966-2-1', 16: 'pq', 18: 'hlg' };
const WEBM_MATRIX = { 0: 'rgb', 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020-ncl' };

function webmColorSpaceInit(colour) {
    const init = {};
    if (WEBM_PRIMARIES[colour.primaries]) init.primaries = WEBM_PRIMARIES[colour.primaries];
    if (WEBM_TRANSFER[colour.transfer]) init.transfer = WEBM_TRANSFER[colour.transfer];
    if (WEBM_MATRIX[colour.matrix]) init.matrix = WEBM_MATRIX[colour.matrix];
    if (colour.range === 1) init.fullRange = false;
    else if (colour.range === 2) init.fullRange = true;
    return Object.keys(init).length ? init : null;
}

const pad2 = n => String(n).padStart(2, '0');
const hex2 = n => n.toString(16).padStart(2, '0');

function buildVideoDecoderConfig(track, firstKeyFrameData, { includeColorSpace = true, hardwareAcceleration = 'no-preference' } = {}) {
    const { pixelWidth: width, pixelHeight: height } = track.video;
    const colour = track.colour || {};
    const config = { codec: '', codedWidth: width, codedHeight: height, hardwareAcceleration };
    if (track.video.displayWidth && track.video.displayHeight) {
        config.displayAspectWidth = track.video.displayWidth;
        config.displayAspectHeight = track.video.displayHeight;
    }

    switch (track.codecId) {
    case 'V_VP8':
        config.codec = 'vp8';
        break;
    case 'V_VP9': {
        const header = parseVP9FrameHeader(firstKeyFrameData) || { profile: 0, bitDepth: 8, subsamplingX: 1, subsamplingY: 1 };
        const fps = track.defaultDuration ? 1e9 / track.defaultDuration : 30;
        config.codec = `vp09.${pad2(header.profile)}.${pad2(vp9Level(width, height, fps))}.${pad2(header.bitDepth)}`;
        if (colour.primaries !== undefined || colour.transfer !== undefined || colour.matrix !== undefined) {
            const chroma = header.subsamplingX && header.subsamplingY ? (colour.chromaSitingVert === 2 ? 0 : 1) : header.subsamplingX ? 2 : 3;
            config.codec += `.${pad2(chroma)}.${pad2(colour.primaries ?? 1)}.${pad2(colour.transfer ?? 1)}.${pad2(colour.matrix ?? 1)}.${colour.range === 2 ? '01' : '00'}`;
        }
        break;
    }
    case 'V_AV1': {
        const c = track.codecPrivate;
        if (c && c.length >= 4) {
            const profile = c[1] >> 5;
            const level = c[1] & 0x1F;
            const tier = (c[2] >> 7) & 1;
            const highBitDepth = (c[2] >> 6) & 1;
            const twelveBit = (c[2] >> 5) & 1;
            const bitDepth = twelveBit ? 12 : highBitDepth ? 10 : 8;
            config.codec = `av01.${profile}.${pad2(level)}${tier ? 'H' : 'M'}.${pad2(bitDepth)}`;
        } else
            config.codec = 'av01.0.08M.08';
        break;
    }
    case 'V_MPEG4/ISO/AVC': {
        const c = track.codecPrivate;
        config.codec = `avc1.${hex2(c[1])}${hex2(c[2])}${hex2(c[3])}`;
        config.description = c;
        break;
    }
    default:
        throw new Error(`Unsupported video codec ${track.codecId}`);
    }

    if (includeColorSpace) {
        const colorSpace = webmColorSpaceInit(colour);
        if (colorSpace)
            config.colorSpace = colorSpace;
    }
    return config;
}

if (typeof module !== 'undefined')
    module.exports = { WebMDemuxer, parseVP9FrameHeader, buildVideoDecoderConfig, vp9Level, webmColorSpaceInit };
