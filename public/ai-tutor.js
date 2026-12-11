// 共用 AI 蘇格拉底式多輪互動對話與類題練習模組（給 wrong-book.html 與 classroom.html 使用）
(function () {
  const _items = new Map();
  const _chats = new Map(); // id -> { history: [], solved: false, fullExplanation: '' }
  let _seq = 0;

  function getToken() {
    try { return localStorage.getItem('yx_token') || ''; } catch (e) { return ''; }
  }

  async function callApi(fn, args) {
    const res = await fetch('/api/quiz', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fn, args: args || [], token: getToken() }),
    });
    const j = await res.json();
    if (!j || !j.ok) {
      throw new Error((j && (j.message || j.error)) || 'AI 服務暫時無法使用');
    }
    return j.result;
  }

  function register(item) {
    const id = 'aiq_' + (++_seq);
    _items.set(id, item);
    return id;
  }

  function escHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  // 安全渲染數學符號：保留合法 <math>...</math>，並將 AI 偶爾輸出的 LaTeX ($\frac{a}{b}$) 轉為原生 MathML 上下分數
  function formatMathHtml(raw) {
    const kept = [];
    let s = String(raw || '').replace(/<math[\s\S]*?<\/math>/gi, (m) => {
      kept.push(m);
      return `@@MATH_${kept.length - 1}@@`;
    });
    s = escHtml(s);
    // 轉換 $...$ 或裸露的 \frac{a}{b}
    s = s.replace(/\$\$([\s\S]*?)\$\$|\$([^$]+?)\$/g, (_, a, b) => convertLatex(a || b));
    s = s.replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, (_, n, d) => `<math><mfrac><mn>${n}</mn><mn>${d}</mn></mfrac></math>`);
    s = s.replace(/@@MATH_(\d+)@@/g, (_, i) => kept[Number(i)] || '');
    return s;
  }

  function convertLatex(tex) {
    let t = String(tex || '').trim();
    t = t.replace(/(\d+)\s*\\frac\{([^{}]+)\}\{([^{}]+)\}/g, (_, w, n, d) => `${w}<math><mfrac><mn>${n}</mn><mn>${d}</mn></mfrac></math>`);
    t = t.replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, (_, n, d) => `<math><mfrac><mn>${n}</mn><mn>${d}</mn></mfrac></math>`);
    t = t.replace(/\\times/g, '×').replace(/\\div/g, '÷').replace(/\\cdot/g, '×').replace(/\^\s*\\circ/g, '°');
    return t;
  }

  function buttonsHtml(item) {
    const id = register(item);
    return `
      <div style="margin-top:10px;display:flex;flex-wrap:wrap;gap:8px;">
        <button type="button" class="btn btn-outline" style="padding:5px 12px;font-size:0.85rem;border-color:#93c5fd;color:#1d4ed8;background:#eff6ff;" onclick="AiTutor.explain('${id}')">💡 AI 蘇格拉底對話引導</button>
        <button type="button" class="btn btn-outline" style="padding:5px 12px;font-size:0.85rem;border-color:#c4b5fd;color:#6d28d9;background:#f5f3ff;" onclick="AiTutor.practice('${id}')">🎯 類題練習</button>
      </div>
      <div id="box_${id}" style="margin-top:8px;"></div>
    `;
  }

  function renderChatBox(id, loading) {
    const box = document.getElementById('box_' + id);
    const state = _chats.get(id);
    if (!box || !state) return;

    const bubbles = state.history.map((m) => {
      const isAi = m.role === 'assistant';
      return isAi
        ? `<div style="display:flex;justify-content:flex-start;margin-bottom:8px;">
             <div style="max-width:88%;background:#fff;border:1px solid #bfdbfe;color:#1f2937;padding:9px 12px;border-radius:12px 12px 12px 2px;font-size:0.92rem;">
               <span style="font-size:0.75rem;color:#2563eb;font-weight:700;display:block;margin-bottom:2px;">🤖 AI 老師</span>
               ${formatMathHtml(m.content)}
             </div>
           </div>`
        : `<div style="display:flex;justify-content:flex-end;margin-bottom:8px;">
             <div style="max-width:85%;background:#2563eb;color:#fff;padding:8px 12px;border-radius:12px 12px 2px 12px;font-size:0.92rem;">
               ${formatMathHtml(m.content)}
             </div>
           </div>`;
    }).join('');

    const fullId = 'full_' + id;
    box.innerHTML = `
      <div style="padding:14px;border-radius:12px;background:#eff6ff;border:1px solid #bfdbfe;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
          <span style="font-weight:700;color:#1e40af;font-size:0.92rem;">💬 蘇格拉底一問一答引導</span>
          ${state.solved ? '<span style="background:#dcfce7;color:#15803d;padding:2px 9px;border-radius:999px;font-size:0.78rem;font-weight:700;">🎉 自己想通囉！</span>' : ''}
        </div>
        <div id="chat_scroll_${id}" style="max-height:320px;overflow-y:auto;padding-right:4px;">
          ${bubbles}
          ${loading ? '<div style="font-size:0.86rem;color:#1d4ed8;padding:4px 0;">🤖 老師正在思考下一句提示...</div>' : ''}
          ${state.lastError ? `<div style="padding:8px 10px;border-radius:8px;background:#fef2f2;color:#b91c1c;font-size:0.86rem;margin-top:4px;">⚠️ ${escHtml(state.lastError)}</div>` : ''}
        </div>
        ${!state.solved && !loading ? `
          <div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:6px;">
            <button type="button" class="btn btn-outline" style="padding:4px 9px;font-size:0.8rem;background:#fff;" onclick="AiTutor.sendReply('${id}', '我不太確定，可以再給我一點小線索嗎？')">🤔 再給我一點線索</button>
            <button type="button" class="btn btn-outline" style="padding:4px 9px;font-size:0.8rem;background:#fff;" onclick="AiTutor.sendReply('${id}', '我覺得答案可能是題目裡提到的關鍵字，對嗎？')">💡 我試著猜猜看</button>
          </div>
          <div style="margin-top:8px;display:flex;gap:6px;">
            <input id="inp_${id}" type="text" placeholder="輸入你的想法或答案..." style="flex:1;padding:7px 10px;border:1px solid #93c5fd;border-radius:8px;font-size:0.92rem;background:#fff;" onkeydown="if(event.key==='Enter'){AiTutor.sendInput('${id}');}" />
            <button type="button" class="btn btn-primary" style="padding:7px 14px;font-size:0.88rem;" onclick="AiTutor.sendInput('${id}')">送出</button>
          </div>
        ` : ''}
        <div style="margin-top:8px;">
          <button type="button" class="btn btn-outline" style="padding:3px 9px;font-size:0.78rem;" onclick="document.getElementById('${fullId}').style.display='block';this.style.display='none';">還是有點卡？點我看完整解析</button>
          <div id="${fullId}" style="display:none;margin-top:8px;padding-top:8px;border-top:1px dashed #93c5fd;font-size:0.9rem;color:#1f2937;">
            <strong>📖 完整解析：</strong>${formatMathHtml(state.fullExplanation || '')}
          </div>
        </div>
      </div>
    `;
    const scrollEl = document.getElementById('chat_scroll_' + id);
    if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
  }

  async function explain(id) {
    const item = _items.get(id);
    const box = document.getElementById('box_' + id);
    if (!item || !box) return;
    _chats.set(id, { history: [], solved: false, fullExplanation: '' });
    renderChatBox(id, true);
    try {
      const res = await callApi('socraticChatTurn', [
        item.quizName || '',
        item.question || '',
        item.userAnswer || '',
        item.correctAnswer || '',
        item.article || '',
        [],
      ]);
      const state = _chats.get(id);
      state.history.push({ role: 'assistant', content: res.reply });
      state.solved = Boolean(res.solved);
      state.fullExplanation = res.fullExplanation || '';
      renderChatBox(id, false);
    } catch (e) {
      box.innerHTML = `<div style="padding:10px;border-radius:8px;background:#fef2f2;color:#b91c1c;font-size:0.88rem;">⚠️ ${escHtml(e.message)}</div>`;
    }
  }

  function sendInput(id) {
    const inp = document.getElementById('inp_' + id);
    if (!inp) return;
    const text = inp.value.trim();
    if (!text) return;
    inp.value = '';
    sendReply(id, text);
  }

  async function sendReply(id, text) {
    const item = _items.get(id);
    const state = _chats.get(id);
    if (!item || !state) return;
    state.lastError = '';
    state.history.push({ role: 'user', content: text });
    renderChatBox(id, true);
    try {
      const res = await callApi('socraticChatTurn', [
        item.quizName || '',
        item.question || '',
        item.userAnswer || '',
        item.correctAnswer || '',
        item.article || '',
        state.history,
      ]);
      state.history.push({ role: 'assistant', content: res.reply });
      state.solved = Boolean(res.solved);
      if (res.fullExplanation) state.fullExplanation = res.fullExplanation;
      renderChatBox(id, false);
      const inp = document.getElementById('inp_' + id);
      if (inp) inp.focus();
    } catch (e) {
      state.history.pop(); // 失敗時移除剛送出的 user 訊息，避免污染對話歷史
      state.lastError = e.message;
      renderChatBox(id, false);
    }
  }

  async function practice(id) {
    const item = _items.get(id);
    const box = document.getElementById('box_' + id);
    if (!item || !box) return;
    box.innerHTML = '<div style="padding:12px;border-radius:10px;background:#f5f3ff;color:#5b21b6;font-size:0.9rem;">🎯 AI 老師正在為你出類似題目，請稍候...</div>';
    try {
      const q = await callApi('generateSimilarQuestion', [
        item.quizName || '',
        item.question || '',
        item.correctAnswer || '',
        item.article || '',
      ]);
      const simId = 'sim_' + id;
      window['__sim_' + id] = q;
      box.innerHTML = `
        <div id="${simId}" style="padding:14px;border-radius:10px;background:#f5f3ff;border:1px solid #ddd6fe;">
          <div style="font-weight:700;color:#5b21b6;margin-bottom:6px;">🎯 類題小挑戰（AI 專屬出題）</div>
          <div style="font-weight:600;font-size:1rem;margin-bottom:10px;">${q.question}</div>
          <div id="${simId}_opts">
            ${q.options.map((opt, idx) => `
              <button type="button" class="opt-btn" style="padding:9px 12px;margin:5px 0;font-size:0.95rem;" onclick="AiTutor.checkSimilar('${id}', ${idx})">${opt}</button>
            `).join('')}
          </div>
          <div id="${simId}_fb" style="margin-top:8px;"></div>
        </div>
      `;
    } catch (e) {
      box.innerHTML = `<div style="padding:10px;border-radius:8px;background:#fef2f2;color:#b91c1c;font-size:0.88rem;">⚠️ ${escHtml(e.message)}</div>`;
    }
  }

  function checkSimilar(id, optIdx) {
    const q = window['__sim_' + id];
    const fb = document.getElementById('sim_' + id + '_fb');
    const optsEl = document.getElementById('sim_' + id + '_opts');
    if (!q || !fb) return;
    const picked = q.options[optIdx];
    const isOk = picked === q.answer;
    if (optsEl) {
      optsEl.querySelectorAll('button').forEach((b, i) => {
        b.disabled = true;
        if (q.options[i] === q.answer) b.style.borderColor = '#16a34a';
        if (i === optIdx && !isOk) b.style.borderColor = '#dc2626';
      });
    }
    fb.innerHTML = `
      <div style="padding:10px;border-radius:8px;background:${isOk ? '#dcfce7' : '#fee2e2'};color:${isOk ? '#166534' : '#991b1b'};font-size:0.9rem;">
        <strong>${isOk ? '🎉 答對了！你真的學會這題的觀念了！' : `😅 差一點點！正確答案是「${q.answer}」`}</strong>
        <div style="margin-top:4px;color:#1f2937;">📖 解析：${q.explanation}</div>
        <button type="button" class="btn btn-outline" style="margin-top:8px;padding:4px 10px;font-size:0.82rem;" onclick="AiTutor.practice('${id}')">🔄 再練一題類似題</button>
      </div>
    `;
  }

  window.AiTutor = { buttonsHtml, explain, sendInput, sendReply, practice, checkSimilar, formatMathHtml };
})();
