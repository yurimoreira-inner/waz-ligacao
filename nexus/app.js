/* Nexus V1: antessala, ligação por voz (Gemini Live), materiais e fim. */
(function () {
  'use strict';
  var ENDPOINT = (document.currentScript && document.currentScript.dataset.endpoint) || 'http://localhost:8787';
  var MIC_RATE = 16000, OUT_RATE = 24000, ECHO_GATE = 0.03;
  var $ = function (id) { return document.getElementById(id); };

  // ---------- sessão e rastreio ----------
  var SID = (function () { try { var v = sessionStorage.getItem('nexus_sid'); if (!v) { v = Date.now().toString(36) + Math.random().toString(36).slice(2, 10); sessionStorage.setItem('nexus_sid', v); } return v; } catch (e) { return Date.now().toString(36) + Math.random().toString(36).slice(2, 10); } })();
  var ATTR = (function () {
    var q = new URLSearchParams(location.search), a = {};
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'gclid'].forEach(function (k) { if (q.get(k)) a[k] = q.get(k); });
    a.referrer = document.referrer || ''; a.pagina = location.href; a.device = /Mobi|Android/i.test(navigator.userAgent) ? 'mobile' : 'desktop';
    return a;
  })();
  function post(path, body) {
    return fetch(ENDPOINT + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ sid: SID }, body || {})), keepalive: true });
  }
  function track(evento, dados) { post('/event', { evento: evento, dados: dados || {} }).catch(function () {}); }
  track('abriu_pagina', ATTR);

  function show(id) {
    document.querySelectorAll('.scr').forEach(function (s) { s.classList.toggle('on', s.id === id); });
    window.scrollTo(0, 0);
  }

  // ---------- estado da ligação ----------
  var usedHandle = false, ws = null, setupCfg = null, active = false, connected = false, resumeHandle = null, reconnecting = false, reconTries = 0, alt = false;
  var outCtx = null, outGain = null, playHead = 0, sources = [];
  var micCtx = null, micNode = null, micStream = null, micMuted = false, spkMuted = false;
  var transcript = [], curIn = '', curOut = '', contexto = {}, resumo = null, startedAt = 0, timerIv = null, closing = false;

  var workletCode = 'class C extends AudioWorkletProcessor{constructor(){super();this.b=[];this.n=0}process(i){var c=i[0][0];if(!c)return true;this.b.push(new Float32Array(c));this.n+=c.length;if(this.n>=2048){var a=new Float32Array(this.n),o=0;for(var k=0;k<this.b.length;k++){a.set(this.b[k],o);o+=this.b[k].length}this.b=[];this.n=0;this.port.postMessage(a,[a.buffer])}return true}}registerProcessor("nx-cap",C);';
  function rms(f) { var s = 0; for (var i = 0; i < f.length; i++) s += f[i] * f[i]; return Math.sqrt(s / f.length); }
  function to16k(f, from) { var r = from / MIC_RATE, n = Math.floor(f.length / r), o = new Int16Array(n); for (var i = 0; i < n; i++) { var x = i * r, lo = Math.floor(x), hi = Math.min(lo + 1, f.length - 1); var s = f[lo] + (f[hi] - f[lo]) * (x - lo); s = Math.max(-1, Math.min(1, s)); o[i] = s < 0 ? s * 0x8000 : s * 0x7fff; } return o; }
  function b64(i16) { var b = new Uint8Array(i16.buffer), s = ''; for (var i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return btoa(s); }
  function fromB64(d) { var s = atob(d), n = s.length / 2, o = new Float32Array(n); for (var i = 0; i < n; i++) { var v = s.charCodeAt(2 * i) | (s.charCodeAt(2 * i + 1) << 8); if (v >= 32768) v -= 65536; o[i] = v / 32768; } return o; }
  function isSpeaking() { return outCtx && playHead > outCtx.currentTime + 0.02; }

  function setStatus(html) { $('status').innerHTML = html; }
  var WAVE = '<span class="wave"><b style="height:8px"></b><b style="height:13px;animation-delay:.12s"></b><b style="height:9px;animation-delay:.24s"></b><b style="height:14px;animation-delay:.36s"></b><b style="height:10px;animation-delay:.48s"></b></span>';
  var lastSpeak = null;
  function uiLoop() {
    if (!active) return;
    var sp = isSpeaking();
    if (sp !== lastSpeak) {
      lastSpeak = sp;
      $('avatar').classList.toggle('speaking', sp);
      $('imgFala').style.opacity = sp ? '1' : '0';
      if (connected) setStatus(sp ? WAVE + 'Nexus está falando' : (micMuted ? 'Microfone silenciado' : 'Ouvindo você…'));
    }
    requestAnimationFrame(uiLoop);
  }
  function tick() { var s = Math.floor((Date.now() - startedAt) / 1000); $('timer').textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }

  // ---------- áudio de saída ----------
  function setupOut() {
    outCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: OUT_RATE });
    outGain = outCtx.createGain();
    var comp = outCtx.createDynamicsCompressor(); comp.threshold.value = -22; comp.knee.value = 18; comp.ratio.value = 3.5;
    outGain.connect(comp);
    try { // via <audio>: toca no iPhone mesmo no silencioso
      var dest = outCtx.createMediaStreamDestination(); comp.connect(dest);
      var el = $('outAudio'); el.srcObject = dest.stream; var p = el.play(); if (p && p.catch) p.catch(function () { comp.disconnect(); comp.connect(outCtx.destination); });
    } catch (e) { comp.connect(outCtx.destination); }
    if (outCtx.state !== 'running') outCtx.resume().catch(function () {});
  }
  function playChunk(data) {
    if (!outCtx) return;
    if (outCtx.state === 'suspended') outCtx.resume().catch(function () {});
    var f = fromB64(data), buf = outCtx.createBuffer(1, f.length, OUT_RATE); buf.getChannelData(0).set(f);
    var src = outCtx.createBufferSource(); src.buffer = buf; src.connect(outGain);
    var now = outCtx.currentTime; if (playHead < now + 0.05) playHead = now + 0.15;
    src.start(playHead); playHead += buf.duration; sources.push(src);
    src.onended = function () { sources = sources.filter(function (s) { return s !== src; }); };
  }
  function stopPlayback() { sources.forEach(function (s) { try { s.stop(); } catch (e) {} }); sources = []; playHead = 0; }

  // ---------- microfone ----------
  async function startMic() {
    try { micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
    catch (e) { track('mic_negado'); $('typebox').classList.add('on'); return false; }
    micCtx = new (window.AudioContext || window.webkitAudioContext)();
    await micCtx.audioWorklet.addModule(URL.createObjectURL(new Blob([workletCode], { type: 'text/javascript' })));
    micNode = new AudioWorkletNode(micCtx, 'nx-cap');
    micNode.port.onmessage = function (e) {
      if (!ws || ws.readyState !== 1 || !connected || micMuted) return;
      if (isSpeaking() && rms(e.data) < ECHO_GATE) return; // anti-eco enquanto o Nexus fala
      ws.send(JSON.stringify({ realtimeInput: { audio: { data: b64(to16k(e.data, micCtx.sampleRate)), mimeType: 'audio/pcm;rate=16000' } } }));
    };
    micCtx.createMediaStreamSource(micStream).connect(micNode);
    return true;
  }

  // ---------- conexão ----------
  function fetchToken() {
    var ac = new AbortController(), t = setTimeout(function () { ac.abort(); }, 12000);
    return fetch(ENDPOINT + '/token' + (alt ? '?alt=1' : ''), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: ac.signal })
      .then(function (r) { clearTimeout(t); return r.json().then(function (j) { if (!r.ok || j.error) throw new Error(j.error || r.status); return j; }); });
  }
  function openWs(cfg, resume) {
    setupCfg = cfg;
    usedHandle = !!(resume && resumeHandle);
    if (usedHandle) cfg.setup.setup.sessionResumption = { handle: resumeHandle };
    var mine = new WebSocket(cfg.wsUrl), chain = Promise.resolve();
    ws = mine;
    mine.onopen = function () { mine.send(JSON.stringify(cfg.setup)); };
    mine.onmessage = function (ev) {
      chain = chain.then(function () { return ev.data instanceof Blob ? ev.data.text() : ev.data; })
        .then(function (txt) { if (ws === mine) handle(JSON.parse(txt)); }).catch(function () {});
    };
    mine.onclose = function () { if (ws !== mine || !active || closing) return; reconnect(); };
  }
  function reconnect() {
    if (reconnecting || !active) return;
    reconnecting = true; connected = false; stopPlayback(); setStatus('Reconectando…');
    reconTries++;
    if (reconTries > 3) { reconnecting = false; endCall('falha_conexao'); return; }
    if (reconTries === 2) alt = true;
    setTimeout(function () {
      fetchToken().then(function (cfg) { reconnecting = false; openWs(cfg, true); }).catch(function () { reconnecting = false; reconnect(); });
    }, 800 * reconTries);
  }
  function contextoRetomada() {
    var ult = transcript.slice(-12).map(function (t) { return (t.role === 'nexus' ? 'Você' : 'Dono') + ': ' + t.text; }).join('\n');
    return 'A conexão caiu por um instante e voltou (não comente isso). Fim da conversa até agora:\n' + ult + '\nContinue de onde parou, sem se reapresentar.';
  }

  function flushTurn() {
    if (curIn.trim()) transcript.push({ role: 'dono', text: curIn.trim(), t: Date.now() });
    if (curOut.trim()) transcript.push({ role: 'nexus', text: curOut.trim(), t: Date.now() });
    curIn = ''; curOut = '';
  }
  function handle(msg) {
    if (msg.sessionResumptionUpdate) { if (msg.sessionResumptionUpdate.resumable && msg.sessionResumptionUpdate.newHandle) resumeHandle = msg.sessionResumptionUpdate.newHandle; return; }
    if (msg.setupComplete) {
      var first = !connected && transcript.length === 0 && !startedAt;
      connected = true; reconTries = 0; lastSpeak = null;
      if (!startedAt) { startedAt = Date.now(); timerIv = setInterval(tick, 1000); }
      if (first) {
        track('conectado');
        ws.send(JSON.stringify({ clientContent: { turns: [{ role: 'user', parts: [{ text: 'O dono acabou de tocar em Começar agora. Faça a sua abertura.' }] }], turnComplete: true } }));
      } else if (!usedHandle) {
        ws.send(JSON.stringify({ clientContent: { turns: [{ role: 'user', parts: [{ text: contextoRetomada() }] }], turnComplete: true } }));
      }
      setStatus('Ouvindo você…');
      return;
    }
    var sc = msg.serverContent;
    if (sc) {
      if (sc.interrupted) { stopPlayback(); return; }
      if (sc.inputTranscription && sc.inputTranscription.text) { if (curOut.trim()) { transcript.push({ role: 'nexus', text: curOut.trim(), t: Date.now() }); curOut = ''; } curIn += sc.inputTranscription.text; }
      if (sc.outputTranscription && sc.outputTranscription.text) { if (curIn.trim()) { transcript.push({ role: 'dono', text: curIn.trim(), t: Date.now() }); curIn = ''; } curOut += sc.outputTranscription.text; $('cap').textContent = ''; }
      if (sc.modelTurn && sc.modelTurn.parts) sc.modelTurn.parts.forEach(function (p) { if (p.inlineData && p.inlineData.data) playChunk(p.inlineData.data); });
      if (sc.turnComplete) { flushTurn(); saveSessao('em_conversa'); if (closing) finishAfterSpeech(); }
    }
    if (msg.toolCall && msg.toolCall.functionCalls) {
      var resps = [];
      msg.toolCall.functionCalls.forEach(function (fc) {
        var a = fc.args || {};
        if (fc.name === 'registrar_contexto') { Object.keys(a).forEach(function (k) { if (a[k] !== '' && a[k] != null) contexto[k] = a[k]; }); track('contexto', a); }
        if (fc.name === 'encerrar_diagnostico') { resumo = a; closing = true; track('diagnostico_encerrado', a); }
        resps.push({ id: fc.id, name: fc.name, response: { ok: true } });
      });
      try { ws.send(JSON.stringify({ toolResponse: { functionResponses: resps } })); } catch (e) {}
      saveSessao(closing ? 'diagnostico_completo' : 'em_conversa');
    }
  }
  var finishTimer = null;
  function finishAfterSpeech() {
    clearTimeout(finishTimer);
    (function wait() { if (isSpeaking()) { finishTimer = setTimeout(wait, 300); return; } finishTimer = setTimeout(function () { endCall('concluido'); }, 900); })();
  }

  function saveSessao(status) {
    post('/sessao', { status: status, contexto: contexto, resumo: resumo, transcricao: transcript, attr: ATTR, duracao_seg: startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0 }).catch(function () {});
  }

  async function startCall() {
    var btn = $('startBtn'); btn.disabled = true; $('anteErr').textContent = '';
    track('comecar');
    setupOut(); // precisa do toque do usuário
    show('s-call'); active = true; setStatus('Conectando…'); requestAnimationFrame(uiLoop);
    await startMic();
    try { openWs(await fetchToken(), false); }
    catch (e) {
      active = false; show('s-ante'); btn.disabled = false;
      $('anteErr').textContent = 'Não consegui conectar agora. Tente de novo em instantes.';
      track('erro_token', { msg: String(e && e.message) });
    }
  }
  function endCall(motivo) {
    if (!active) return;
    active = false; closing = false; flushTurn();
    clearInterval(timerIv);
    try { if (ws) { ws.onclose = null; ws.close(); } } catch (e) {}
    stopPlayback();
    try { micStream && micStream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    try { micCtx && micCtx.close(); } catch (e) {}
    track('ligacao_encerrada', { motivo: motivo, duracao_seg: startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0 });
    saveSessao(resumo ? 'diagnostico_completo' : 'ligacao_encerrada');
    show('s-mat');
  }

  // ---------- botões da ligação ----------
  $('startBtn').onclick = startCall;
  $('endBtn').onclick = function () { endCall('encerrou'); };
  $('muteBtn').onclick = function () {
    micMuted = !micMuted; this.classList.toggle('off', micMuted); lastSpeak = null;
    this.lastChild.textContent = micMuted ? 'Ativar' : 'Silenciar';
  };
  $('spkBtn').onclick = function () {
    spkMuted = !spkMuted; if (outGain) outGain.gain.value = spkMuted ? 0 : 1; this.classList.toggle('off', spkMuted);
  };
  function sendText() {
    var v = $('typeIn').value.trim(); if (!v || !ws || ws.readyState !== 1) return;
    transcript.push({ role: 'dono', text: v, t: Date.now(), via: 'texto' });
    ws.send(JSON.stringify({ clientContent: { turns: [{ role: 'user', parts: [{ text: v }] }], turnComplete: true } }));
    $('typeIn').value = '';
  }
  $('typeSend').onclick = sendText;
  $('typeIn').onkeydown = function (e) { if (e.key === 'Enter') sendText(); };

  // ---------- materiais ----------
  var arquivos = [];
  $('drop').onclick = function () { $('fileIn').click(); };
  $('fileIn').onchange = function () {
    Array.prototype.forEach.call(this.files, function (f) { upload(f); });
    this.value = '';
  };
  function upload(f) {
    var row = document.createElement('div'); row.innerHTML = '<span></span><span style="color:#4A5550">enviando…</span>';
    row.firstChild.textContent = f.name; $('files').appendChild(row);
    if (f.size > 25 * 1024 * 1024) { row.lastChild.textContent = 'muito grande (máx. 25 MB)'; return; }
    post('/upload', { nome: f.name }).then(function (r) { return r.json(); }).then(function (d) {
      if (!d.uploadUrl) throw new Error('sem url');
      return fetch(d.uploadUrl, { method: 'PUT', headers: { 'Content-Type': f.type || 'application/octet-stream', 'x-upsert': 'true' }, body: f }).then(function (r) {
        if (!r.ok) throw new Error(r.status);
        arquivos.push({ nome: f.name, caminho: d.caminho, tamanho: f.size });
        row.lastChild.textContent = 'enviado'; row.lastChild.style.color = '#0B8A3C';
        track('arquivo_enviado', { nome: f.name });
      });
    }).catch(function () { row.lastChild.textContent = 'falhou, tente de novo'; row.lastChild.style.color = '#E5383B'; });
  }
  // Cartão WhatsApp (opcional; código ainda de exemplo nesta fase)
  var waNumero = '', waAutorizado = false;
  $('waHead').onclick = function () { var b = $('waBody'); b.style.display = b.style.display === 'none' ? 'block' : 'none'; };
  $('waGerar').onclick = function () {
    waNumero = $('waNum').value.trim(); waAutorizado = $('waOk').checked;
    if (!waNumero || !waAutorizado) { $('matErr').textContent = !waNumero ? 'Coloque o seu número de WhatsApp.' : 'Falta autorizar a leitura para gerar o código.'; return; }
    $('matErr').textContent = '';
    var a = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', c = '';
    for (var i = 0; i < 8; i++) { c += a[Math.floor(Math.random() * a.length)]; if (i === 3) c += '-'; }
    $('waCode').textContent = c;
    $('waS0').style.display = 'none'; $('waS1').style.display = 'block';
    track('wa_codigo_gerado');
  };
  $('waColei').onclick = function () { $('waS1').style.display = 'none'; $('waS2').style.display = 'block'; track('wa_colou_codigo'); };

  $('matBtn').onclick = function () {
    var b = this; b.disabled = true;
    post('/materiais', { instagram: $('inIg').value.trim(), site: $('inSite').value.trim(), google: $('inGoogle').value.trim(), wa_numero: waNumero, wa_autorizado: waAutorizado, arquivos: arquivos })
      .then(function () { track('materiais_enviados'); fim(); })
      .catch(function () { b.disabled = false; $('matErr').textContent = 'Não consegui salvar agora. Tente de novo.'; });
  };
  $('skipBtn').onclick = function () { track('materiais_pulou'); fim(); };

  // ---------- fim ----------
  var ROTULOS = [['negocio', 'Negócio'], ['o_que_vende', 'O que vende'], ['cidade', 'Cidade'], ['clientes_ativos', 'Clientes hoje'], ['ticket_medio', 'Ticket médio'], ['plano', 'Plano'], ['retencao', 'Retenção'], ['motivo_saida', 'Por que saem'], ['faturamento_mes', 'Faturamento'], ['custos', 'Custos'], ['funcionarios', 'Equipe'], ['lucro_mes', 'Sobra por mês'], ['capacidade', 'Capacidade'], ['como_chega_cliente', 'Como chega cliente'], ['leads_mes', 'Interessados/mês'], ['investimento_trafego', 'Já investiu em anúncio'], ['instagram', 'Instagram'], ['meta', 'Meta'], ['prazo_meta', 'Prazo'], ['gargalo', 'O que trava'], ['ja_tentou', 'Já tentou'], ['tempo_disponivel', 'Seu tempo']];
  function brl(v) { var n = parseFloat(String(v).replace(/[^\d,.]/g, '').replace(/\.(?=\d{3})/g, '').replace(',', '.')); return isNaN(n) ? null : n; }
  function card(t, s) {
    var d = document.createElement('div'); d.className = 'card'; d.style.display = 'block'; d.style.padding = '14px 16px';
    d.innerHTML = '<b style="display:block;font-size:13px;letter-spacing:.8px;text-transform:uppercase;color:#8FE8B2"></b><span style="display:block;margin-top:4px;font-size:15px;color:#fff;line-height:1.45"></span>';
    d.firstChild.textContent = t; d.lastChild.textContent = s; return d;
  }
  function fim() {
    var nome = (contexto.nome || '').split(' ')[0];
    $('fimTitle').textContent = nome ? nome + ', aqui está a minha leitura.' : 'Aqui está a minha leitura.';
    $('fimSub').textContent = (resumo && resumo.resumo) ? resumo.resumo : 'Com o que você me contou e os materiais que enviar, o plano sai em cima de números reais, não de achismo.';
    var rev = $('revCards'); rev.innerHTML = '';
    var garg = (resumo && resumo.gargalo_principal) || contexto.gargalo;
    if (garg) rev.appendChild(card('O gargalo', garg));
    var lucro = brl(contexto.lucro_mes), meta = brl((resumo && resumo.meta) || contexto.meta);
    if (lucro && meta && meta > lucro) rev.appendChild(card('A distância até a meta', 'Entre o que sobra hoje e a sua meta faltam R$ ' + (meta - lucro).toLocaleString('pt-BR') + ' por mês' + (contexto.prazo_meta ? ', em ' + contexto.prazo_meta : '') + '.'));
    else if (meta) rev.appendChild(card('A meta', 'R$ ' + meta.toLocaleString('pt-BR') + ' por mês' + (contexto.prazo_meta ? ' em ' + contexto.prazo_meta : '') + '.'));
    if (contexto.retencao) rev.appendChild(card('Retenção', contexto.retencao));
    if (contexto.capacidade) rev.appendChild(card('Capacidade', contexto.capacidade));
    var box = $('facts'); box.innerHTML = '';
    ROTULOS.filter(function (r) { return contexto[r[0]]; }).forEach(function (r) {
      var d = document.createElement('div'); d.className = 'fact';
      d.innerHTML = '<span></span><b></b>'; d.firstChild.textContent = r[1]; d.lastChild.textContent = contexto[r[0]];
      box.appendChild(d);
    });
    if (!box.children.length) box.innerHTML = '<div class="fact"><span>Tudo certo</span><b>A gente segue com o que você enviou.</b></div>';
    show('s-fim');
  }
})();
