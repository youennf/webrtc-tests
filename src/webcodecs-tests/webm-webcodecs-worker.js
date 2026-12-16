// DedicatedWorker: owns the WebM source, one VideoDecoder + VideoTrackGenerator per pipeline.
'use strict';

importScripts(`webm-demuxer.js${self.location.search}`, `webm-webcodecs-player.js${self.location.search}`);

const log = message => self.postMessage({ type: 'log', message });
const setStatus = status => self.postMessage({ type: 'status', status });

let player = null;
let generators = [];

function init(pipelineDefinitions) {
    if (typeof VideoTrackGenerator === 'undefined') {
        setStatus('VideoTrackGenerator is not available in this worker (check MediaStreamTrackProcessingEnabled)');
        return;
    }
    generators = pipelineDefinitions.map(() => new VideoTrackGenerator());
    const pipelines = pipelineDefinitions.map((definition, index) => {
        const writer = generators[index].writable.getWriter();
        writer.closed.catch(e => log(`[${definition.name}] VideoTrackGenerator writable errored: ${e}`));
        return {
            ...definition,
            writeFrame: frame => writer.write(frame).catch(e => log(`[${definition.name}] writer.write() rejected: ${e}`)),
        };
    });
    player = new WebMMultiDecoderPlayer({ log, setStatus, pipelines });
    const tracks = generators.map(generator => generator.track);
    self.postMessage({ type: 'tracks', tracks }, tracks);
    setInterval(() => self.postMessage({ type: 'info', ...player.info() }), 250);
}

self.onmessage = ({ data }) => {
    if (data.type === 'init') {
        init(data.pipelines);
        return;
    }
    if (!player)
        return;
    switch (data.type) {
    case 'load': player.load(data.source); break;
    case 'play': player.setPlaying(true); break;
    case 'pause': player.setPlaying(false); break;
    case 'step': player.step(); break;
    case 'restart': player.restart(); break;
    case 'loop': player.loop = data.value; break;
    case 'pacing': player.setPacing(data.value); break;
    case 'hardwareAcceleration': player.hardwareAcceleration = data.value; player.restart(); break;
    case 'colorSpaceMode': player.setColorSpaceMode(data.index, data.value); break;
    case 'muted': generators.forEach(generator => { generator.muted = data.value; }); break;
    }
};
