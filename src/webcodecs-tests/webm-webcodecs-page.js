// Main-thread UI: spawns the worker, receives one VideoTrackGenerator track per decoder and renders each in a <video>.
'use strict';

const DEFAULT_WEBM_URL = 'https://jyavenard.github.io/htmltests/mediatest/webm/hdr/The%20World%20in%20HDR.webm';
const DYNAMIC_RANGE_LIMITS = ['no-limit', 'constrained', 'standard'];
const COLOR_SPACE_MODE_LABELS = {
    'container': 'Container colorSpace (HDR, e.g. BT.2020 / PQ)',
    'none': 'No colorSpace in config (bitstream only)',
    'sdr-transfer': 'SDR override: container primaries/matrix, BT.709 transfer',
    'sdr-bt709': 'SDR override: BT.709 primaries/transfer/matrix',
};

class VideoPanel {
    constructor(container, { name, colorSpaceMode, dynamicRangeLimit }, { log, onColorSpaceModeChange }) {
        this.name = name;
        this.log = log;

        this.element = document.createElement('div');
        this.element.className = 'panel';
        const header = document.createElement('div');
        header.className = 'panel-header';
        const titleElement = document.createElement('strong');
        titleElement.className = 'panel-title';
        titleElement.textContent = name;
        const settings = document.createElement('span');
        settings.className = 'details panel-settings';

        const colorSpaceLabel = document.createElement('label');
        colorSpaceLabel.textContent = ' decoder config colorSpace ';
        this.colorSpaceSelect = document.createElement('select');
        for (const [value, label] of Object.entries(COLOR_SPACE_MODE_LABELS))
            this.colorSpaceSelect.add(new Option(label, value, false, value === colorSpaceMode));
        this.colorSpaceSelect.onchange = () => onColorSpaceModeChange(this.colorSpaceSelect.value);
        colorSpaceLabel.append(this.colorSpaceSelect);

        const rangeLabel = document.createElement('label');
        rangeLabel.textContent = ' dynamic-range-limit ';
        this.rangeSelect = document.createElement('select');
        for (const value of DYNAMIC_RANGE_LIMITS)
            this.rangeSelect.add(new Option(value, value, false, value === dynamicRangeLimit));
        this.rangeSelect.onchange = () => this.setDynamicRangeLimit(this.rangeSelect.value);
        rangeLabel.append(this.rangeSelect);
        settings.append(colorSpaceLabel, rangeLabel);
        header.append(titleElement, settings);

        this.video = document.createElement('video');
        this.video.autoplay = true;
        this.video.muted = true;
        this.video.playsInline = true;
        this.status = document.createElement('div');
        this.status.className = 'attrs details';
        this.pipelineInfo = document.createElement('div');
        this.pipelineInfo.className = 'attrs pipeline details';
        this.element.append(header, this.video, this.status, this.pipelineInfo);
        container.append(this.element);

        this.presentedTimes = [];
        this.presentedFrames = 0;
        this.setDynamicRangeLimit(dynamicRangeLimit);
    }

    setDynamicRangeLimit(value) {
        if (!CSS.supports('dynamic-range-limit', value))
            this.log(`[${this.name}] ⚠️ CSS.supports('dynamic-range-limit', '${value}') is false`);
        this.video.style.setProperty('dynamic-range-limit', value);
    }

    setTrack(track) {
        this.log(`[${this.name}] received VideoTrackGenerator track ${track.id} (readyState ${track.readyState})`);
        this.video.srcObject = new MediaStream([track]);
        this.video.play().catch(e => this.log(`[${this.name}] video.play() rejected: ${e}`));
        if (this.video.requestVideoFrameCallback) {
            const onFrame = (now, metadata) => {
                this.presentedTimes.push(now);
                this.presentedFrames = metadata.presentedFrames;
                this.video.requestVideoFrameCallback(onFrame);
            };
            this.video.requestVideoFrameCallback(onFrame);
        }
    }

    update(pipelineInfo) {
        const now = performance.now();
        while (this.presentedTimes.length && this.presentedTimes[0] < now - 1000)
            this.presentedTimes.shift();
        const computed = getComputedStyle(this.video).getPropertyValue('dynamic-range-limit') || 'unsupported';
        this.status.textContent = `<video> ${this.video.videoWidth}x${this.video.videoHeight}, readyState ${this.video.readyState}, computed dynamic-range-limit: ${computed}, presented ${this.presentedFrames} frames (${this.presentedTimes.length} fps)`;
        if (pipelineInfo !== undefined)
            this.pipelineInfo.textContent = pipelineInfo;
    }
}

function setupWebMVideoTrackGeneratorPage({ panels: panelDefinitions }) {
    const params = new URLSearchParams(location.search);
    const controls = document.getElementById('controls');
    controls.innerHTML = `
        <div class="row">
            <button id="playPause">Pause</button>
            <button id="step">Step</button>
            <button id="restart">Restart</button>
            <button id="toggleDetails">Show details</button>
        </div>
        <div class="row details">
            <input id="url" type="url" size="110">
            <button id="load">Load URL</button>
            <input id="file" type="file" accept=".webm,.mkv,video/webm,video/x-matroska">
        </div>
        <div class="row details">
            <label><input id="loop" type="checkbox" checked> Loop</label>
            <label>Pacing <select id="pacing">
                <option value="realtime">Real time (decoders in sync)</option>
                <option value="fast">Decode and write as fast as possible (no sync)</option>
            </select></label>
            <label>hardwareAcceleration <select id="hw">
                <option>no-preference</option><option>prefer-hardware</option><option>prefer-software</option>
            </select></label>
            <label><input id="muted" type="checkbox"> VideoTrackGenerator.muted</label>
        </div>`;

    const $ = id => document.getElementById(id);
    const logElement = $('log');
    const log = message => {
        console.log(message);
        logElement.textContent += `[${(performance.now() / 1000).toFixed(3)}] ${message}\n`;
        logElement.scrollTop = logElement.scrollHeight;
    };
    // Errors stay visible in demo mode, regular status only with details.
    const setStatus = status => {
        $('status').textContent = status;
        $('status').classList.toggle('error', /fail|error|not (available|supported)/i.test(status));
    };

    const setDetailsVisible = visible => {
        document.body.classList.toggle('show-details', visible);
        $('toggleDetails').textContent = visible ? 'Hide details' : 'Show details';
    };
    setDetailsVisible(params.has('details'));
    $('toggleDetails').onclick = () => setDetailsVisible(!document.body.classList.contains('show-details'));

    // Cache-bust the worker scripts so edits are always picked up.
    const worker = new Worker(`webm-webcodecs-worker.js?v=${Date.now()}`);
    const panelsContainer = $('panels');
    const panels = panelDefinitions.map((definition, index) => new VideoPanel(panelsContainer, definition, {
        log,
        onColorSpaceModeChange: value => worker.postMessage({ type: 'colorSpaceMode', index, value }),
    }));

    let info = { global: '', pipelines: [] };
    worker.onerror = event => {
        log(`Worker error: ${event.message}`);
        setStatus(`Worker error: ${event.message}`);
    };
    worker.onmessage = ({ data }) => {
        switch (data.type) {
        case 'log': log(`[worker] ${data.message}`); break;
        case 'status': setStatus(data.status); break;
        case 'info': info = data; break;
        case 'tracks': data.tracks.forEach((track, index) => panels[index].setTrack(track)); break;
        }
    };
    worker.postMessage({ type: 'init', pipelines: panelDefinitions.map(({ name, colorSpaceMode }) => ({ name, colorSpaceMode })) });

    const send = (type, value) => worker.postMessage({ type, value });
    const load = source => worker.postMessage({ type: 'load', source });

    $('url').value = params.get('url') || DEFAULT_WEBM_URL;
    $('load').onclick = () => load(new URL($('url').value, location.href).href);
    $('file').onchange = () => { if ($('file').files[0]) load($('file').files[0]); };
    let playing = true;
    $('playPause').onclick = () => {
        playing = !playing;
        send(playing ? 'play' : 'pause');
        $('playPause').textContent = playing ? 'Pause' : 'Play';
    };
    $('step').onclick = () => {
        playing = false;
        send('step');
        $('playPause').textContent = 'Play';
    };
    $('restart').onclick = () => send('restart');
    $('loop').onchange = () => send('loop', $('loop').checked);
    $('pacing').onchange = () => send('pacing', $('pacing').value);
    $('hw').onchange = () => send('hardwareAcceleration', $('hw').value);
    $('muted').onchange = () => send('muted', $('muted').checked);

    setInterval(() => {
        panels.forEach((panel, index) => panel.update(info.pipelines[index]));
        $('info').textContent = `matchMedia('(dynamic-range: high)'): ${matchMedia('(dynamic-range: high)').matches}, matchMedia('(video-dynamic-range: high)'): ${matchMedia('(video-dynamic-range: high)').matches}\n${info.global}`;
    }, 250);

    if (!params.has('noautoload'))
        load(new URL($('url').value, location.href).href);
}
