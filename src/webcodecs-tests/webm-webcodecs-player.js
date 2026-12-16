// WebCodecs WebM player, meant to run in a DedicatedWorker.
// One WebM source (progressive fetch + demux) feeds N decoder pipelines. Each pipeline has its own
// VideoDecoder (with its own VideoDecoderConfig.colorSpace) and its own VideoTrackGenerator.
// All pipelines are paced by a single clock so that they output the same frames at the same time.
'use strict';

// How each pipeline sets VideoDecoderConfig.colorSpace. WebKit ignores the colour fields of the
// vp09 codec string, so config.colorSpace is what overrides the colour space of decoded frames.
const DECODER_COLOR_SPACE_MODES = {
    // HDR: as signaled by the WebM container (BT.2020 / PQ for "The World in HDR").
    'container': colour => webmColorSpaceInit(colour),
    // No colorSpace in config: whatever the bitstream signals.
    'none': () => null,
    // SDR: keep container primaries / matrix / range, override transfer to BT.709.
    'sdr-transfer': colour => ({ ...(webmColorSpaceInit(colour) || {}), transfer: 'bt709' }),
    // SDR: full BT.709 override.
    'sdr-bt709': colour => ({ primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: webmColorSpaceInit(colour)?.fullRange ?? false }),
};

class WebMSource {
    constructor({ log, onReady, onData }) {
        this.log = log;
        this.onReady = onReady;
        this.onData = onData;
        this.videoTrack = null;
        this.samples = [];
        this.keyFrameCount = 0;
        this.firstKeyIndex = -1;
        this.allDataReceived = false;
        this.bytesReceived = 0;
        this.bytesTotal = 0;
        this.abortController = new AbortController();
    }

    get frameDuration() {
        return this.videoTrack?.defaultDuration ? Math.round(this.videoTrack.defaultDuration / 1000) : undefined;
    }

    get ready() {
        return this.firstKeyIndex >= 0;
    }

    abort() {
        this.abortController.abort();
    }

    async load(source) {
        const signal = this.abortController.signal;
        const demuxer = new WebMDemuxer({
            log: this.log,
            onTracks: tracks => this.onTracks(tracks),
            onBlock: (track, block) => this.onBlock(track, block),
        });

        let stream;
        if (typeof source === 'string') {
            this.log(`Fetching ${source}`);
            const response = await fetch(source, { signal });
            if (!response.ok)
                throw new Error(`HTTP status ${response.status}`);
            this.bytesTotal = Number(response.headers.get('content-length')) || 0;
            stream = response.body;
        } else {
            this.log(`Reading local file ${source.name}`);
            this.bytesTotal = source.size;
            stream = source.stream();
        }
        if (this.bytesTotal)
            demuxer.reserve(this.bytesTotal);

        const reader = stream.getReader();
        signal.addEventListener('abort', () => reader.cancel().catch(() => {}));
        for (;;) {
            const { done, value } = await reader.read();
            if (signal.aborted)
                return;
            if (done)
                break;
            this.bytesReceived += value.byteLength;
            demuxer.append(value);
            this.onData();
        }
        demuxer.end();
        this.allDataReceived = true;
        this.log(`Download complete: ${(this.bytesReceived / 1e6).toFixed(1)} MB, ${this.samples.length} video samples, ${this.keyFrameCount} key frames`);
        this.onData();
    }

    onTracks(tracks) {
        for (const track of tracks) {
            const { codecPrivate, ...rest } = track;
            this.log(`Track: ${JSON.stringify(rest)}${codecPrivate ? ` codecPrivate: ${codecPrivate.length} bytes` : ''}`);
        }
        this.videoTrack = tracks.find(track => track.type === 1) || null;
        if (!this.videoTrack)
            this.log('No video track found');
    }

    onBlock(track, block) {
        if (track !== this.videoTrack)
            return;
        this.samples.push(block);
        if (!block.key)
            return;
        ++this.keyFrameCount;
        if (this.firstKeyIndex < 0) {
            this.firstKeyIndex = this.samples.length - 1;
            this.onReady();
        }
    }

    info() {
        const lines = [];
        const total = this.bytesTotal ? ` / ${(this.bytesTotal / 1e6).toFixed(1)}` : '';
        lines.push(`Downloaded: ${(this.bytesReceived / 1e6).toFixed(1)}${total} MB${this.allDataReceived ? ' (complete)' : ''}, video samples: ${this.samples.length}, key frames: ${this.keyFrameCount}`);
        if (this.videoTrack) {
            const t = this.videoTrack;
            lines.push(`Track: ${t.codecId} ${t.video.pixelWidth}x${t.video.pixelHeight}${t.defaultDuration ? ` @ ${(1e9 / t.defaultDuration).toFixed(3)} fps` : ''}, Colour ${JSON.stringify(t.colour)}, Mastering ${JSON.stringify(t.mastering)}`);
        }
        return lines.join('\n');
    }
}

class DecoderPipeline {
    constructor(player, { name, colorSpaceMode, writeFrame }) {
        this.player = player;
        this.name = name;
        this.colorSpaceMode = colorSpaceMode;
        this.writeFrame = writeFrame;
        this.generation = 0;
        this.frameQueue = [];
        this.decoder = null;
        this.lastFrameInfo = null;
        this.reset();
    }

    log(message) {
        this.player.log(`[${this.name}] ${message}`);
    }

    reset() {
        ++this.generation;
        if (this.decoder && this.decoder.state !== 'closed')
            this.decoder.close();
        this.decoder = null;
        for (const frame of this.frameQueue)
            frame.close();
        this.frameQueue = [];
        this.state = 'idle'; // idle | configuring | ready | failed
        this.config = null;
        this.nextDecodeIndex = 0;
        this.flushing = false;
        this.flushed = false;
        this.firstFrameLogged = false;
        this.stats = { decoded: 0, written: 0, dropped: 0 };
        this.decodeTimes = [];
        this.writeTimes = [];
    }

    get active() {
        return this.state === 'configuring' || this.state === 'ready';
    }

    get ended() {
        return this.state === 'failed' || (this.state === 'ready' && this.player.source.allDataReceived && this.flushed && !this.frameQueue.length);
    }

    fail(message) {
        this.log(message);
        this.state = 'failed';
        this.player.updateStatus();
    }

    async configure() {
        const source = this.player.source;
        const generation = this.generation;
        this.state = 'configuring';
        let config;
        try {
            config = buildVideoDecoderConfig(source.videoTrack, source.samples[source.firstKeyIndex].data, {
                includeColorSpace: false,
                hardwareAcceleration: this.player.hardwareAcceleration,
            });
            const colorSpace = DECODER_COLOR_SPACE_MODES[this.colorSpaceMode](source.videoTrack.colour || {});
            if (colorSpace)
                config.colorSpace = colorSpace;
        } catch (e) {
            this.fail(`Cannot build decoder config: ${e}`);
            return;
        }
        this.config = config;
        this.log(`VideoDecoderConfig (colorSpace mode "${this.colorSpaceMode}"): ${JSON.stringify(config, (key, value) => key === 'description' ? `${value.byteLength} bytes` : value)}`);

        if (typeof VideoDecoder === 'undefined') {
            this.fail('VideoDecoder is not available in workers');
            return;
        }
        let support;
        try {
            support = await VideoDecoder.isConfigSupported(config);
        } catch (e) {
            if (generation === this.generation)
                this.fail(`isConfigSupported threw ${e}`);
            return;
        }
        if (generation !== this.generation)
            return;
        this.log(`isConfigSupported: ${support.supported}, resolved colorSpace ${JSON.stringify(support.config?.colorSpace ?? null)}`);
        if (!support.supported) {
            this.fail(`Config not supported: ${config.codec}`);
            return;
        }

        const decoder = new VideoDecoder({
            output: frame => this.onFrame(frame, generation),
            error: error => {
                if (generation === this.generation)
                    this.fail(`VideoDecoder error: ${error.name}: ${error.message}`);
            },
        });
        decoder.ondequeue = () => this.pump();
        decoder.configure(config);
        this.decoder = decoder;
        this.nextDecodeIndex = source.firstKeyIndex;
        this.state = 'ready';
        this.player.updateStatus();
        this.pump();
    }

    onFrame(frame, generation) {
        if (generation !== this.generation) {
            frame.close();
            return;
        }
        ++this.stats.decoded;
        this.decodeTimes.push(performance.now());
        if (!this.firstFrameLogged) {
            this.firstFrameLogged = true;
            this.log(`First frame: ${JSON.stringify(describeVideoFrame(frame))}`);
        }
        if (this.player.pacing === 'fast' && this.player.playing)
            this.present(frame); // No pacing, pipelines are not kept in sync in that mode.
        else
            this.frameQueue.push(frame);
        this.pump();
    }

    pump() {
        const decoder = this.decoder;
        const source = this.player.source;
        if (!decoder || decoder.state !== 'configured')
            return;
        while (this.nextDecodeIndex < source.samples.length
            && decoder.decodeQueueSize < this.player.maxDecodeQueueSize
            && this.frameQueue.length < this.player.maxQueuedFrames) {
            const sample = source.samples[this.nextDecodeIndex++];
            try {
                decoder.decode(new EncodedVideoChunk({
                    type: sample.key ? 'key' : 'delta',
                    timestamp: sample.timestamp,
                    duration: source.frameDuration,
                    data: sample.data,
                }));
            } catch (e) {
                this.log(`decode() threw ${e}`);
                return;
            }
        }
        if (source.allDataReceived && this.nextDecodeIndex >= source.samples.length && !this.flushing) {
            this.flushing = true;
            const generation = this.generation;
            decoder.flush().then(() => {
                if (generation === this.generation)
                    this.flushed = true;
            }, e => {
                if (generation === this.generation)
                    this.log(`flush() rejected: ${e}`);
            });
        }
    }

    // Writes the most recent queued frame with timestamp <= mediaTime, closing older ones.
    presentUpTo(mediaTime) {
        let frame = null;
        while (this.frameQueue.length && this.frameQueue[0].timestamp <= mediaTime) {
            if (frame) {
                frame.close();
                ++this.stats.dropped;
            }
            frame = this.frameQueue.shift();
        }
        if (frame)
            this.present(frame);
        return !!frame;
    }

    flushQueue() {
        while (this.frameQueue.length)
            this.present(this.frameQueue.shift());
    }

    // Hands the frame over to the VideoTrackGenerator, which closes it.
    present(frame) {
        this.lastFrameInfo = describeVideoFrame(frame);
        ++this.stats.written;
        this.writeTimes.push(performance.now());
        try {
            this.writeFrame(frame);
        } catch (e) {
            frame.close();
            this.log(`Writing frame failed: ${e}`);
        }
    }

    info() {
        const lines = [`state ${this.state}, colorSpace mode "${this.colorSpaceMode}"`];
        if (this.config)
            lines.push(`config: codec ${this.config.codec}, hardwareAcceleration ${this.config.hardwareAcceleration}, colorSpace ${JSON.stringify(this.config.colorSpace ?? null)}`);
        if (this.decoder)
            lines.push(`decoder: state ${this.decoder.state}, decodeQueueSize ${this.decoder.decodeQueueSize}, queued frames ${this.frameQueue.length}, next sample ${this.nextDecodeIndex}/${this.player.source?.samples.length ?? 0}${this.flushed ? ', flushed' : ''}`);
        lines.push(`decoded ${this.stats.decoded} (${countLastSecond(this.decodeTimes)} fps), written ${this.stats.written} (${countLastSecond(this.writeTimes)} fps), dropped before write ${this.stats.dropped}`);
        if (this.lastFrameInfo)
            lines.push(`last written frame: ${JSON.stringify(this.lastFrameInfo)}`);
        return lines.join('\n');
    }
}

class WebMMultiDecoderPlayer {
    constructor({ log, setStatus, pipelines }) {
        this.log = log;
        this.setStatus = setStatus;
        this.loop = true;
        this.pacing = 'realtime';
        this.hardwareAcceleration = 'no-preference';
        this.maxDecodeQueueSize = 4;
        this.maxQueuedFrames = 6;
        this.playing = true;
        this.loops = 0;
        this.source = null;
        this.pipelines = pipelines.map(definition => new DecoderPipeline(this, definition));
        this.resetClock();
        this.scheduleTick(0);
    }

    resetClock() {
        this.clockBase = null;
        this.lastPresentedTimestamp = null;
        this.endedReported = false;
        this.stalls = 0;
    }

    async load(input) {
        this.source?.abort();
        for (const pipeline of this.pipelines)
            pipeline.reset();
        this.resetClock();
        this.loops = 0;
        this.setStatus('Downloading…');
        const source = this.source = new WebMSource({
            log: this.log,
            onReady: () => this.configurePipelines(),
            onData: () => this.pump(),
        });
        try {
            await source.load(input);
        } catch (e) {
            if (e.name === 'AbortError')
                return;
            this.log(`Load failed: ${e}`);
            this.setStatus(`Load failed: ${e.message}`);
        }
    }

    configurePipelines() {
        for (const pipeline of this.pipelines)
            pipeline.configure();
    }

    restart() {
        if (!this.source?.ready)
            return;
        for (const pipeline of this.pipelines)
            pipeline.reset();
        this.resetClock();
        this.configurePipelines();
    }

    setColorSpaceMode(index, mode) {
        this.pipelines[index].colorSpaceMode = mode;
        this.restart();
    }

    setPlaying(playing) {
        this.playing = playing;
        this.clockBase = null;
        this.updateStatus();
        if (playing && this.pacing === 'fast')
            this.pipelines.forEach(pipeline => pipeline.flushQueue());
    }

    setPacing(pacing) {
        this.pacing = pacing;
        this.clockBase = null;
        if (this.playing && pacing === 'fast')
            this.pipelines.forEach(pipeline => pipeline.flushQueue());
    }

    updateStatus() {
        const states = this.pipelines.map(pipeline => `${pipeline.name}: ${pipeline.state}`).join(', ');
        this.setStatus(`${this.playing ? 'Playing' : 'Paused'} (${states})`);
    }

    // Advances all pipelines to the next frame timestamp.
    step() {
        if (this.playing)
            this.setPlaying(false);
        const heads = this.pipelines.filter(pipeline => pipeline.frameQueue.length).map(pipeline => pipeline.frameQueue[0].timestamp);
        if (heads.length) {
            const timestamp = Math.min(...heads);
            for (const pipeline of this.pipelines)
                pipeline.presentUpTo(timestamp);
            this.lastPresentedTimestamp = timestamp;
        }
        this.pump();
    }

    pump() {
        for (const pipeline of this.pipelines)
            pipeline.pump();
    }

    scheduleTick(delay) {
        setTimeout(() => this.tick(performance.now()), delay);
    }

    tick(now) {
        let nextDelay = 4;
        this.pump();
        const active = this.pipelines.filter(pipeline => pipeline.active);

        if (this.playing && this.pacing === 'realtime' && active.length) {
            if (!this.clockBase) {
                // Start (or resume after a stall) only once every active pipeline has a frame, to keep them in sync.
                const waiting = active.filter(pipeline => !pipeline.frameQueue.length && !pipeline.ended);
                const heads = active.filter(pipeline => pipeline.frameQueue.length).map(pipeline => pipeline.frameQueue[0].timestamp);
                if (!waiting.length && heads.length)
                    this.clockBase = { wall: now, media: Math.min(...heads) };
            }
            if (this.clockBase) {
                const mediaTime = this.clockBase.media + (now - this.clockBase.wall) * 1000;
                for (const pipeline of active) {
                    if (pipeline.presentUpTo(mediaTime))
                        this.lastPresentedTimestamp = Math.max(this.lastPresentedTimestamp ?? -Infinity, pipeline.lastFrameInfo.timestamp);
                }
                const starved = active.some(pipeline => !pipeline.frameQueue.length && !pipeline.ended);
                if (starved && this.lastPresentedTimestamp !== null && mediaTime > this.lastPresentedTimestamp + 3 * (this.source.frameDuration || 33333)) {
                    // A decoder (or the network) cannot keep up: rebase the clock once all pipelines have a frame again.
                    this.clockBase = null;
                    ++this.stalls;
                }
                const heads = active.filter(pipeline => pipeline.frameQueue.length).map(pipeline => pipeline.frameQueue[0].timestamp);
                if (heads.length)
                    nextDelay = Math.min(Math.max((Math.min(...heads) - mediaTime) / 1000, 0), 16);
            }
        }

        this.pump();
        const started = this.pipelines.some(pipeline => pipeline.state !== 'idle');
        if (this.playing && started && this.pipelines.every(pipeline => pipeline.ended || pipeline.state === 'idle')) {
            if (this.loop && this.pipelines.some(pipeline => pipeline.state === 'ready')) {
                ++this.loops;
                this.restart();
            } else if (!this.endedReported) {
                this.endedReported = true;
                this.log('Playback ended');
                this.setStatus('Ended');
            }
        }
        this.scheduleTick(nextDelay);
    }

    info() {
        const global = [];
        if (this.source)
            global.push(this.source.info());
        global.push(`Clock: ${this.clockBase ? 'running' : 'waiting'}, last presented timestamp ${this.lastPresentedTimestamp}, stalls ${this.stalls}, loops ${this.loops}, pacing ${this.pacing}`);
        return { global: global.join('\n'), pipelines: this.pipelines.map(pipeline => pipeline.info()) };
    }
}

function countLastSecond(times) {
    const now = performance.now();
    while (times.length && times[0] < now - 1000)
        times.shift();
    return times.length;
}

function describeVideoFrame(frame) {
    return {
        timestamp: frame.timestamp,
        duration: frame.duration,
        format: frame.format,
        coded: `${frame.codedWidth}x${frame.codedHeight}`,
        display: `${frame.displayWidth}x${frame.displayHeight}`,
        colorSpace: frame.colorSpace?.toJSON ? frame.colorSpace.toJSON() : frame.colorSpace,
    };
}
