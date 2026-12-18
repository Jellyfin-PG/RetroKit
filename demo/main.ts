import { CoreRegistry, RetroKit } from '../src/index';
import {
  type DemoCard,
  decodeCard,
  encodeCard,
  readSave,
  writeSave,
} from './save-storage';

const canvas = (document.getElementById('canvas') ||
  document.getElementById('emu-canvas')) as HTMLCanvasElement;
if (canvas && !canvas.id) {
  canvas.id = 'canvas';
}
const logEl = document.getElementById('log') as HTMLDivElement;
const coreBadge = document.getElementById(
  'active-core-badge',
) as HTMLSpanElement;
const capGrid = document.getElementById('capabilities-grid') as HTMLDivElement;
const statsHud = document.getElementById('stats-hud') as HTMLDivElement;
const assetUrlInput = document.getElementById(
  'asset-base-url',
) as HTMLInputElement;

function log(msg: string) {
  const time = new Date().toLocaleTimeString();
  if (logEl.textContent?.trim() === 'Awaiting ROM load...') {
    logEl.textContent = '';
  }
  const line = `[${time}] ${msg}\n`;
  logEl.textContent += line;
  logEl.scrollTop = logEl.scrollHeight;
}

// Instantiate RetroKit with canvas
const emu = new RetroKit({
  canvas,
  assetBaseUrl: assetUrlInput?.value || '/libretro-cores',
  debug: true,
});
(window as any).emu = emu;
const saveStatus = document.getElementById('save-operation-status');
let activeSaveKey: string | null = null;
let openingSaveKey: string | null = null;
let transientSlot: Uint8Array | null = null;

function reportSave(message: string) {
  if (saveStatus) saveStatus.textContent = message;
  log(message);
}

async function loadUploadedGame(
  file: File,
  options: NonNullable<Parameters<typeof emu.load>[1]>,
) {
  const key = JSON.stringify([
    'file',
    file.name,
    file.size,
    options.system || 'auto',
  ]);
  let initialSram: DemoCard | undefined;
  try {
    initialSram = await readSave<DemoCard>(`card:${key}`);
  } catch {
    reportSave('Browser save storage could not be read.');
  }
  openingSaveKey = key;
  try {
    const selected = assetUrlInput?.value.trim();
    const local = selected === '/libretro-cores' || !selected;
    const core = options.core
      ? CoreRegistry.getCore(options.core)
      : CoreRegistry.resolveCoreFromFileName(file.name, options.system);
    const standalone =
      core?.family === 'play'
        ? '/standalone/play'
        : core?.family === 'dolphin'
          ? '/standalone/gamecube'
          : undefined;
    await emu.load(file, {
      ...options,
      initialSram,
      ...(local && standalone && { coresDirectory: standalone }),
    });
    if (initialSram)
      reportSave('Restored the browser-saved memory card / SRAM.');
  } finally {
    openingSaveKey = null;
  }
}

assetUrlInput?.addEventListener('input', () => {
  if (assetUrlInput.value) {
    emu.setCoresDirectory(assetUrlInput.value);
  }
});

function renderCapabilities() {
  capGrid.innerHTML = '';
  const caps = emu.capabilities;
  for (const [key, val] of Object.entries(caps)) {
    const item = document.createElement('div');
    item.className = 'cap-item';
    item.innerHTML = `
      <span>${key}</span>
      <span class="cap-val ${val}">${val}</span>
    `;
    capGrid.appendChild(item);
  }
}

renderCapabilities();

// Event hooks
emu.on('ready', ({ core, gameId }) => {
  activeSaveKey = openingSaveKey ?? JSON.stringify([core, gameId]);
  transientSlot = null;
  if (saveStatus)
    saveStatus.textContent =
      'Ready. Save state or save the in-game memory card.';
  coreBadge.textContent = core.toUpperCase();
  statsHud.textContent = 'FPS: --';
  log(`Game loaded: "${gameId}" running on [${core}]`);
  renderCapabilities();
});

emu.on('fps', ({ fps, vblanksPerSecond, targetVblanksPerSecond }) => {
  const isPlay = coreBadge.textContent === 'PLAY';
  const frameRate = Number.isFinite(fps) ? fps.toFixed(1) : '--';
  const speed =
    vblanksPerSecond !== undefined && targetVblanksPerSecond !== undefined
      ? ` · PS2 speed: ${Math.round((100 * vblanksPerSecond) / targetVblanksPerSecond)}%`
      : '';
  statsHud.textContent = `${isPlay ? 'Presented FPS' : 'FPS'}: ${frameRate}${speed}`;
});

let activePatchFile: File | null = null;

emu.on('sramModified', () => {
  log('Battery SRAM updated by in-game progress (dirty-sync triggered).');
});

emu.on('pause', () => {
  statsHud.textContent = 'FPS: -- (paused)';
  log('Emulation paused.');
});
emu.on('resume', () => log('Emulation resumed.'));
emu.on('stop', () => {
  statsHud.textContent = 'FPS: --';
  log('Emulation stopped (SRAM committed).');
});
emu.on('romPatched', ({ format, originalSize, patchedSize }) => {
  log(
    `[ROM Patcher] Applied ${format} patch in-memory (${(originalSize / 1024).toFixed(1)} KB -> ${(patchedSize / 1024).toFixed(1)} KB).`,
  );
});

// --- RetroAchievements UI & Audio Feedback ---
let toastTimer: any = null;
function playAchievementSound() {
  try {
    const AudioContextClass =
      window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioContextClass) return;
    const ctx = new AudioContextClass();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'triangle';
    osc.connect(gain);
    gain.connect(ctx.destination);

    // Chime Fanfare: C5 -> E5 -> G5 -> C6
    osc.frequency.setValueAtTime(523.25, now);
    osc.frequency.setValueAtTime(659.25, now + 0.08);
    osc.frequency.setValueAtTime(783.99, now + 0.16);
    osc.frequency.setValueAtTime(1046.5, now + 0.24);

    gain.gain.setValueAtTime(0.25, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.65);

    osc.start(now);
    osc.stop(now + 0.65);
  } catch (_) {}
}

function showAchievementToast(achievement: any, hardcore: boolean) {
  playAchievementSound();
  const toast = document.getElementById('cheevos-toast');
  const badgeImg = document.getElementById(
    'cheevos-toast-badge',
  ) as HTMLImageElement;
  const pointsEl = document.getElementById('cheevos-toast-points');
  const titleEl = document.getElementById('cheevos-toast-title');
  const descEl = document.getElementById('cheevos-toast-desc');

  if (!toast || !badgeImg || !pointsEl || !titleEl || !descEl) return;

  badgeImg.src =
    achievement.badgeUrl ||
    'https://media.retroachievements.org/Badge/00001.png';
  pointsEl.textContent = `+${achievement.points} pts${hardcore ? ' [HC]' : ''}`;
  titleEl.textContent = achievement.title;
  descEl.textContent = achievement.description;

  toast.style.display = 'flex';
  // Small delay to allow CSS transition to trigger
  setTimeout(() => toast.classList.add('show'), 20);

  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => {
      if (!toast.classList.contains('show')) toast.style.display = 'none';
    }, 400);
  }, 4500);
}

function renderAchievementsList(
  achievements: any[],
  gameTitle?: string | null,
) {
  const container = document.getElementById('cheevos-list-container');
  const statusEl = document.getElementById('cheevos-game-status');
  if (!container) return;

  if (statusEl) {
    if (gameTitle) {
      statusEl.textContent = `Game: ${gameTitle} (${achievements.length} achievements)`;
    } else if (emu.achievements.gameHash) {
      statusEl.textContent = `Hash: ${emu.achievements.gameHash.slice(0, 10)}... (${achievements.length} achievements)`;
    } else {
      statusEl.textContent = 'No game loaded or awaiting hash lookup...';
    }
  }

  container.innerHTML = '';
  if (achievements.length === 0) {
    container.innerHTML = `<div style="font-size: 11px; color: #64748b; text-align: center; padding: 12px;">${
      emu.achievements.isLoggedIn
        ? 'No achievements found for this game or ROM hash.'
        : 'Connect your RetroAchievements account to view achievements.'
    }</div>`;
    return;
  }

  for (const ach of achievements) {
    const item = document.createElement('div');
    item.className = `cheevos-item ${ach.unlocked ? 'unlocked' : ''}`;
    item.id = `cheevos-item-${ach.id}`;

    const badgeUrl =
      ach.badgeUrl || 'https://media.retroachievements.org/Badge/00001.png';
    item.innerHTML = `
      <img src="${badgeUrl}" class="cheevos-badge-img ${ach.unlocked ? '' : 'locked'}" alt="${ach.title}" />
      <div style="flex: 1; min-width: 0;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 2px;">
          <span style="font-size: 12px; font-weight: 600; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${ach.title}</span>
          <span style="font-size: 11px; font-weight: 700; color: #f59e0b; margin-left: 6px; flex-shrink: 0;">${ach.points} pts</span>
        </div>
        <div style="font-size: 10px; color: #94a3b8; line-height: 1.2; margin-bottom: 4px;">${ach.description}</div>
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <span class="badge ${ach.unlocked ? 'success' : 'secondary'}" style="font-size: 9px; padding: 1px 6px;">
            ${ach.unlocked ? (ach.unlockedHardcore ? 'UNLOCKED [HC]' : 'UNLOCKED') : 'LOCKED'}
          </span>
          ${!ach.unlocked ? `<button class="btn-unlock-test" data-id="${ach.id}" style="font-size: 9px; padding: 2px 6px; background: #3b82f6;">Unlock</button>` : ''}
        </div>
      </div>
    `;

    container.appendChild(item);
  }

  // Attach click handlers to individual test unlock buttons
  container.querySelectorAll('.btn-unlock-test').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      const id = Number(
        (e.currentTarget as HTMLElement).getAttribute('data-id'),
      );
      if (id) {
        log(
          `[RetroAchievements] Manually triggering unlock for achievement ID: ${id}...`,
        );
        await emu.achievements.unlock(id);
      }
    });
  });
}

// RetroAchievements Event Listeners
const cheevosAuthForm = document.getElementById('cheevos-auth-form');
const cheevosProfile = document.getElementById('cheevos-profile');
const cheevosUserDisplay = document.getElementById('cheevos-user-display');
const cheevosScoreDisplay = document.getElementById('cheevos-score-display');
const btnCheevosLogin = document.getElementById('btn-cheevos-login');
const btnCheevosLogout = document.getElementById('btn-cheevos-logout');

emu.on('achievementLogin', ({ user }) => {
  if (cheevosAuthForm) cheevosAuthForm.style.display = 'none';
  if (cheevosProfile) cheevosProfile.style.display = 'block';
  if (cheevosUserDisplay) cheevosUserDisplay.textContent = user.username;
  if (cheevosScoreDisplay)
    cheevosScoreDisplay.textContent = `${user.score || 0} pts`;
  log(
    `[RetroAchievements] Connected as "${user.username}" (${user.score || 0} pts). Hardcore: ${emu.achievements.hardcore ? 'ON' : 'OFF'}.`,
  );
});

emu.on('achievementsLoaded', ({ gameId, gameTitle, achievements }) => {
  log(
    `[RetroAchievements] Loaded ${achievements.length} achievements for "${gameTitle || 'Game'}" (RA Game ID: ${gameId || 'None'}).`,
  );
  renderAchievementsList(achievements, gameTitle);
});

emu.on('achievementUnlocked', ({ achievement, hardcore }) => {
  log(
    `[RetroAchievements] UNLOCKED: "${achievement.title}" (${achievement.points} pts)${hardcore ? ' [HARDCORE]' : ''}! ${achievement.description}`,
  );
  showAchievementToast(achievement, hardcore);

  // Update visual item in list
  const itemEl = document.getElementById(`cheevos-item-${achievement.id}`);
  if (itemEl) {
    itemEl.classList.add('unlocked');
    const img = itemEl.querySelector('.cheevos-badge-img');
    if (img) img.classList.remove('locked');
    const badgeSpan = itemEl.querySelector('.badge');
    if (badgeSpan) {
      badgeSpan.className = 'badge success';
      badgeSpan.textContent = hardcore ? 'UNLOCKED [HC]' : 'UNLOCKED';
    }
    const unlockBtn = itemEl.querySelector('.btn-unlock-test');
    if (unlockBtn) unlockBtn.remove();
  }

  // Update user score display
  if (cheevosScoreDisplay && emu.achievements.user) {
    const currentScore =
      (emu.achievements.user.score || 0) + achievement.points;
    (emu.achievements.user as any).score = currentScore;
    cheevosScoreDisplay.textContent = `${currentScore} pts`;
  }
});

btnCheevosLogin?.addEventListener('click', async () => {
  const userInput = (
    document.getElementById('cheevos-username') as HTMLInputElement
  )?.value.trim();
  const tokenInput = (
    document.getElementById('cheevos-token') as HTMLInputElement
  )?.value.trim();
  const hardcoreInput = (
    document.getElementById('cheevos-hardcore') as HTMLInputElement
  )?.checked;

  if (!userInput || !tokenInput) {
    alert(
      'Please enter your RetroAchievements username and password or Web API Key.',
    );
    return;
  }

  btnCheevosLogin.textContent = 'Connecting...';
  (btnCheevosLogin as HTMLButtonElement).disabled = true;

  emu.achievements.setHardcore(hardcoreInput);
  const res = await emu.achievements.login(userInput, tokenInput);

  btnCheevosLogin.textContent = 'Connect Account';
  (btnCheevosLogin as HTMLButtonElement).disabled = false;

  if (res.success && res.user) {
    localStorage.setItem('ra_username', userInput);
    localStorage.setItem('ra_token', res.user.token || tokenInput);
    localStorage.setItem('ra_hardcore', hardcoreInput ? 'true' : 'false');
  } else {
    alert(`RetroAchievements login failed: ${res.error}`);
    log(`[RetroAchievements] Login error: ${res.error}`);
  }
});

btnCheevosLogout?.addEventListener('click', () => {
  emu.achievements.logout();
  localStorage.removeItem('ra_username');
  localStorage.removeItem('ra_token');
  if (cheevosAuthForm) cheevosAuthForm.style.display = 'block';
  if (cheevosProfile) cheevosProfile.style.display = 'none';
  renderAchievementsList([]);
  log('[RetroAchievements] Logged out.');
});

// Auto-restore saved credentials
const savedUser = localStorage.getItem('ra_username');
const savedToken = localStorage.getItem('ra_token');
const savedHardcore = localStorage.getItem('ra_hardcore') !== 'false';
if (savedUser && savedToken) {
  const uInput = document.getElementById(
    'cheevos-username',
  ) as HTMLInputElement;
  const tInput = document.getElementById('cheevos-token') as HTMLInputElement;
  const hInput = document.getElementById(
    'cheevos-hardcore',
  ) as HTMLInputElement;
  if (uInput) uInput.value = savedUser;
  if (tInput) tInput.value = savedToken;
  if (hInput) hInput.checked = savedHardcore;
  emu.achievements.setHardcore(savedHardcore);
  emu.achievements.login(savedUser, savedToken).catch((e) => {
    log(`Auto-login to RetroAchievements failed: ${e.message}`);
  });
}

document
  .getElementById('btn-cheevos-test')
  ?.addEventListener('click', async () => {
    const testAch = {
      id: 99901,
      title: 'Retro Pioneer',
      description: 'Launch RetroKit with live RetroAchievements integration.',
      points: 25,
      badgeName: '00001',
      badgeUrl: 'https://media.retroachievements.org/Badge/00001.png',
      unlocked: false,
    };

    const existing = emu.achievements.achievements;
    if (!existing.some((a) => a.id === testAch.id)) {
      emu.achievements.setAchievements(
        [testAch, ...existing],
        emu.achievements.gameHash || undefined,
        emu.achievements.gameTitle || 'Testbed',
      );
      renderAchievementsList(
        emu.achievements.achievements,
        emu.achievements.gameTitle || 'Testbed',
      );
    }

    log('[RetroAchievements] Triggering simulated unlock (ID: 99901)...');
    await emu.achievements.unlock(99901);
  });

emu.on('log', ({ message, level }) => {
  log(`[Core ${level.toUpperCase()}] ${message}`);
});
emu.on('error', ({ error, fatal }) => {
  log(`[ERROR${fatal ? ' FATAL' : ''}] ${error.message}`);
});

// DOM Controls
document.getElementById('patch-input')?.addEventListener('change', (e) => {
  const target = e.target as HTMLInputElement;
  activePatchFile = target.files?.[0] || null;
  if (activePatchFile) {
    log(
      `Selected ROM patch: ${activePatchFile.name} (${(activePatchFile.size / 1024).toFixed(1)} KB). Will be applied on next ROM load.`,
    );
  } else {
    log('ROM patch cleared.');
  }
});

document.getElementById('bios-input')?.addEventListener('change', async (e) => {
  const target = e.target as HTMLInputElement;
  const file = target.files?.[0];
  if (!file) return;
  const buf = await file.arrayBuffer();
  emu.bios.register(file.name, buf);
  log(
    `Registered BIOS: "${file.name}" (${(buf.byteLength / 1024).toFixed(1)} KB). Stored in BiosManager.`,
  );
});

const systemSelect = document.getElementById(
  'system-select',
) as HTMLSelectElement;

systemSelect?.addEventListener('change', () => {
  const selected =
    systemSelect.value && systemSelect.value !== 'auto'
      ? systemSelect.value
      : undefined;
  emu.setSystem(selected);
  log(`Target system platform updated to: ${systemSelect.value}`);
});

document.getElementById('file-input')?.addEventListener('change', async (e) => {
  const target = e.target as HTMLInputElement;
  const files = target.files;
  if (!files || files.length === 0) return;

  const selectedSystem =
    systemSelect?.value && systemSelect.value !== 'auto'
      ? systemSelect.value
      : undefined;

  let primaryFile: File = files[0];
  const additionalFiles: Array<{ name: string; data: File }> = [];

  if (files.length > 1) {
    // If multiple files selected, find the cue / m3u descriptor as primary boot file
    const fileList = Array.from(files);
    const cueMatch = fileList.find(
      (f) =>
        f.name.toLowerCase().endsWith('.cue') ||
        f.name.toLowerCase().endsWith('.m3u'),
    );
    if (cueMatch) {
      primaryFile = cueMatch;
    }
    for (const f of fileList) {
      if (f !== primaryFile) {
        additionalFiles.push({ name: f.name, data: f });
      }
    }
    log(
      `Loading multi-file set: "${primaryFile.name}" with ${additionalFiles.length} companion file(s) (${additionalFiles.map((a) => a.name).join(', ')})...`,
    );
  } else {
    log(
      `Loading file: ${primaryFile.name} (${(primaryFile.size / 1024).toFixed(1)} KB)${
        selectedSystem ? ` [System: ${selectedSystem}]` : ''
      }...`,
    );
  }

  try {
    await loadUploadedGame(primaryFile, {
      fileName: primaryFile.name,
      system: selectedSystem,
      additionalFiles: additionalFiles.length > 0 ? additionalFiles : undefined,
      patch: activePatchFile || undefined,
    });
    await emu.play();
  } catch (err: any) {
    log(`Load error: ${err.message}`);
  } finally {
    target.value = '';
  }
});

// Drag and drop ROM files onto the viewport container
const viewportContainer = document.getElementById('viewport-container');
if (viewportContainer) {
  viewportContainer.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  viewportContainer.addEventListener('drop', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;

    const selectedSystem =
      systemSelect?.value && systemSelect.value !== 'auto'
        ? systemSelect.value
        : undefined;

    let primaryFile = files[0];
    const additionalFiles: Array<{ name: string; data: File }> = [];
    if (files.length > 1) {
      const fileList = Array.from(files);
      const cueMatch = fileList.find(
        (f) =>
          f.name.toLowerCase().endsWith('.cue') ||
          f.name.toLowerCase().endsWith('.m3u'),
      );
      if (cueMatch) primaryFile = cueMatch;
      for (const f of fileList) {
        if (f !== primaryFile) additionalFiles.push({ name: f.name, data: f });
      }
    }

    log(
      `Dropped file: ${primaryFile.name} (${(primaryFile.size / 1024).toFixed(1)} KB)...`,
    );
    try {
      await loadUploadedGame(primaryFile, {
        fileName: primaryFile.name,
        system: selectedSystem,
        additionalFiles:
          additionalFiles.length > 0 ? additionalFiles : undefined,
      });
      await emu.play();
    } catch (err: any) {
      log(`Drop load error: ${err.message}`);
    }
  });
}

document.getElementById('btn-play')?.addEventListener('click', async () => {
  await emu.play();
  log('Playback resumed.');
});
document.getElementById('btn-pause')?.addEventListener('click', () => {
  emu.pause();
  log('Playback paused.');
});
document.getElementById('btn-restart')?.addEventListener('click', async () => {
  log('Restarting game...');
  await emu.restart();
  log('Game restarted.');
});
document.getElementById('btn-stop')?.addEventListener('click', async () => {
  await emu.stop();
  statsHud.textContent = 'FPS: --';
  log('Emulation stopped (SRAM committed, screen cleared).');
});
document.getElementById('btn-destroy')?.addEventListener('click', async () => {
  await emu.destroy();
  coreBadge.textContent = 'DISPOSED';
  statsHud.textContent = 'FPS: --';
  log('Engine disposed (WASM memory released, audio closed, canvas cleared).');
});

let saveBusy = false;
const saveControls = [
  'btn-save-state',
  'btn-load-state',
  'btn-flush-sram',
  'btn-download-sram',
  'sram-file-input',
];

async function withSaveOperation(
  progress: string,
  operation: (key: string) => Promise<string>,
) {
  if (saveBusy) return;
  if (!activeSaveKey || !emu.isRunning()) {
    reportSave('Load a game before using saves.');
    return;
  }
  saveBusy = true;
  for (const id of saveControls) {
    const control = document.getElementById(id) as
      | HTMLButtonElement
      | HTMLInputElement
      | null;
    if (control) control.disabled = true;
  }
  reportSave(progress);
  try {
    reportSave(await operation(activeSaveKey));
  } catch (error) {
    reportSave(
      'Save operation failed: ' +
        (error instanceof Error ? error.message : String(error)),
    );
  } finally {
    saveBusy = false;
    for (const id of saveControls) {
      const control = document.getElementById(id) as
        | HTMLButtonElement
        | HTMLInputElement
        | null;
      if (control) control.disabled = false;
    }
  }
}

document.getElementById('btn-save-state')?.addEventListener('click', () => {
  void withSaveOperation('Capturing save state for slot 0...', async (key) => {
    if (!emu.capabilities.saveStates)
      return 'This core does not support save states.';
    const bytes = await emu.state.getStateBuffer();
    if (!bytes?.byteLength)
      return 'Play! or the active core could not capture a state.';
    transientSlot = bytes;
    try {
      await writeSave(`state:${key}`, bytes);
      return 'Saved slot 0 in this browser.';
    } catch {
      return 'Saved slot 0 for this session only. Browser storage was unavailable.';
    }
  });
});

document.getElementById('btn-load-state')?.addEventListener('click', () => {
  void withSaveOperation('Restoring save state from slot 0...', async (key) => {
    if (!emu.capabilities.saveStates)
      return 'This core does not support save states.';
    const bytes = transientSlot ?? (await readSave<Uint8Array>(`state:${key}`));
    if (!bytes) return 'No saved state in slot 0 for this game.';
    return (await emu.state.loadState(bytes))
      ? 'Restored slot 0.'
      : 'The core could not restore slot 0.';
  });
});

document.getElementById('btn-flush-sram')?.addEventListener('click', () => {
  void withSaveOperation(
    'Reading the in-game memory card / SRAM...',
    async (key) => {
      if (!emu.capabilities.sram)
        return 'This core does not support memory card / SRAM saves.';
      await emu.sram.flushSram();
      const data = await emu.sram.getSram();
      if (!data) return 'The memory card is empty. Save inside the game first.';
      await writeSave(`card:${key}`, data);
      return 'Saved the memory card / SRAM in this browser.';
    },
  );
});

let saveDownloadUrl: string | undefined;
function downloadSave(blob: Blob, name: string) {
  const link = document.getElementById(
    'save-download-link',
  ) as HTMLAnchorElement | null;
  if (!link) throw new Error('Save download link is not available.');
  if (saveDownloadUrl) URL.revokeObjectURL(saveDownloadUrl);
  saveDownloadUrl = URL.createObjectURL(blob);
  link.href = saveDownloadUrl;
  link.download = name;
  link.textContent = `Download ${name}`;
  link.hidden = false;
  link.click();
}
window.addEventListener('pagehide', (event) => {
  if (!event.persisted && saveDownloadUrl) URL.revokeObjectURL(saveDownloadUrl);
});

document.getElementById('btn-download-sram')?.addEventListener('click', () => {
  void withSaveOperation('Preparing memory card / SRAM export...', async () => {
    if (!emu.capabilities.sram)
      return 'This core does not support memory card / SRAM saves.';
    await emu.sram.flushSram();
    const data = await emu.sram.getSram();
    if (!data) return 'The memory card is empty. Save inside the game first.';
    if (data instanceof Uint8Array) {
      const ext = emu.currentCore?.system === 'pico8' ? 'pdat' : 'srm';
      const name = `savegame.${ext}`;
      downloadSave(
        new Blob([new Uint8Array(data)], { type: 'application/octet-stream' }),
        name,
      );
      return `Exported ${name}.`;
    }
    downloadSave(
      new Blob([encodeCard(data)], { type: 'application/json' }),
      'savegame.json',
    );
    return 'Prepared savegame.json. Use the download link if it did not start automatically.';
  });
});

document
  .getElementById('sram-file-input')
  ?.addEventListener('change', async (event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      await withSaveOperation(
        'Importing memory card / SRAM...',
        async (key) => {
          if (!emu.capabilities.sram)
            return 'This core does not support memory card / SRAM saves.';
          const data = file.name.toLowerCase().endsWith('.json')
            ? decodeCard(await file.text())
            : new Uint8Array(await file.arrayBuffer());
          if (!(await emu.sram.setSram(data, { restart: true }))) {
            return 'The core rejected this file. Play! memory-card exports use JSON.';
          }
          try {
            await writeSave(`card:${key}`, data);
          } catch {
            return 'Imported and requested a restart, but browser storage could not save a copy.';
          }
          return 'Imported and saved the memory card / SRAM. Game restart requested.';
        },
      );
    } finally {
      input.value = '';
    }
  });

// Virtual Controller Input Injection Buttons
document
  .getElementById('btn-input-dpad-up')
  ?.addEventListener('mousedown', () => {
    emu.input.player(0).sendButton('DPAD_UP', true);
  });
document
  .getElementById('btn-input-dpad-up')
  ?.addEventListener('mouseup', () => {
    emu.input.player(0).sendButton('DPAD_UP', false);
  });

document
  .getElementById('btn-input-action-a')
  ?.addEventListener('mousedown', () => {
    emu.input.player(0).sendButton('ACTION_DOWN', true);
  });
document
  .getElementById('btn-input-action-a')
  ?.addEventListener('mouseup', () => {
    emu.input.player(0).sendButton('ACTION_DOWN', false);
  });

document
  .getElementById('btn-input-stick-right')
  ?.addEventListener('mousedown', () => {
    emu.input.player(0).sendAxis('L_STICK_X', 1.0);
  });
document
  .getElementById('btn-input-stick-right')
  ?.addEventListener('mouseup', () => {
    emu.input.player(0).sendAxis('L_STICK_X', 0.0);
  });

document.getElementById('btn-aspect-43')?.addEventListener('click', () => {
  emu.video.setAspectRatio('4:3');
  log('Aspect ratio changed to 4:3.');
});
document.getElementById('btn-aspect-169')?.addEventListener('click', () => {
  emu.video.setAspectRatio('16:9');
  log('Aspect ratio changed to 16:9.');
});
document.getElementById('btn-aspect-auto')?.addEventListener('click', () => {
  emu.video.setAspectRatio('auto');
  log('Aspect ratio changed to Auto (native).');
});

document
  .getElementById('btn-screenshot')
  ?.addEventListener('click', async () => {
    try {
      const blob = await emu.video.takeScreenshot('image/png');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `screenshot-${Date.now()}.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      log('Screenshot captured and downloaded.');
    } catch (err: any) {
      log(`Screenshot failed: ${err.message}`);
    }
  });
