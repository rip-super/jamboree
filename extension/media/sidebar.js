// @ts-check
(function () {
    // @ts-ignore
    const vscode = acquireVsCodeApi();
    const app = /** @type {HTMLElement} */ (document.getElementById("app"));

    /** @type {any} */
    let state = null;
    let editingProfile = false;
    let profileError = "";
    let profileSaving = false;
    let joinError = "";
    let joining = false;
    /** @type {Record<string, string>} */
    const drafts = {};

    const esc = (/** @type {unknown} */ s) =>
        String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] || c);

    const HEX = /^#[0-9a-f]{6}$/i;

    function formatDuration(/** @type {number} */ ms) {
        const total = Math.floor(Math.max(0, ms) / 60000);
        if (total < 1) return "<1m";
        const h = Math.floor(total / 60), m = total % 60;
        return h > 0 ? `${h}h ${m}m` : `${m}m`;
    }
    function formatAgo(/** @type {number} */ ts) {
        const minutes = Math.floor(Math.max(0, Date.now() - ts) / 60000);
        if (minutes < 1) return "just now";
        if (minutes < 60) return `${minutes}m ago`;
        const hours = Math.floor(minutes / 60);
        if (hours < 24) return `${hours}h ago`;
        return `${Math.floor(hours / 24)}d ago`;
    }

    function avatar(/** @type {{name:string,color:string,avatar:string|null}} */ u, size = "md") {
        const glyph = u.avatar || (u.name.trim()[0] || "?").toUpperCase();
        return `<span class="avatar avatar-${size}${u.avatar ? "" : " avatar-letter"}" data-person="${esc(u.color)}" aria-hidden="true">${esc(glyph)}</span>`;
    }

    function renderUnreachable() {
        return `
        <section class="section">
            <h2 class="heading">Can't reach the server</h2>
            <p class="muted">Jamboree couldn't connect to <code>${esc(state.serverUrl)}</code>. Check that the server is running, or point the extension at a different one.</p>
            <div class="row">
                <button class="btn" data-action="reconnect">Try again</button>
                <button class="btn btn-secondary" data-action="openSettings">Change server</button>
            </div>
        </section>`;
    }

    function renderProfile() {
        const me = state.me;
        if (!me) {
            return `<section class="section profile"><p class="muted">Signing in…</p></section>`;
        }
        if (editingProfile) return renderProfileEditor(me);

        const isDefault = me.name === "Guest";
        return `
        <section class="section profile">
            <div class="profile-row">
                ${avatar(me, "lg")}
                <div class="profile-text">
                    <div class="profile-name">${esc(me.name)}</div>
                    <div class="muted small">${me.github
                ? `GitHub · @${esc(me.github)}`
                : `Guest profile · <button class="btn-link" data-action="signInWithGitHub">Sign in with GitHub</button>`}</div>
                </div>
                <button class="btn-link" data-action="editProfile">Edit</button>
            </div>
            ${isDefault ? `<p class="nudge">Pick a name so friends know who's typing. <button class="btn-link" data-action="editProfile">Set your name</button></p>` : ""}
        </section>`;
    }

    function renderProfileEditor(/** @type {any} */ me) {
        const name = drafts["profile-name"] ?? (me.name === "Guest" ? "" : me.name);
        const emoji = drafts["profile-emoji"] ?? (me.avatar || state.emojis[0]);
        const color = drafts["profile-color"] ?? me.color;
        const preview = { name: name || me.name, avatar: emoji, color };
        const swatches = state.colors.map((/** @type {string} */ c, /** @type {number} */ i) => `
            <label class="swatch" data-person="${esc(c)}" title="${esc(c)}">
                <input type="radio" id="profile-color-${i}" name="profile-color" value="${esc(c)}" ${c.toLowerCase() === color.toLowerCase() ? "checked" : ""} aria-label="Color ${i + 1}">
                <span></span>
            </label>`).join("");

        return `
        <section class="section profile">
            <form class="form" id="profile-form" novalidate>
                <div class="profile-row">
                    ${avatar(preview, "lg")}
                    <div class="profile-text">
                        <div class="profile-name">${esc(preview.name)}</div>
                        <div class="muted small">This is how you show up to others</div>
                    </div>
                </div>
                <label class="field">
                    <span class="label">Name</span>
                    <input id="profile-name" class="input" type="text" maxlength="32" value="${esc(name)}" placeholder="What friends call you" autocomplete="off">
                </label>
                <fieldset class="field">
                    <legend class="label">Emoji</legend>
                    <div class="emojis" role="radiogroup" aria-label="Emoji">${state.emojis.map((/** @type {string} */ e, /** @type {number} */ i) => `
                        <button type="button" id="profile-emoji-${i}" class="emoji${e === emoji ? " is-selected" : ""}" role="radio" aria-checked="${e === emoji}" data-action="pickEmoji" data-emoji="${esc(e)}" title="${esc(e)}">${esc(e)}</button>`).join("")}
                    </div>
                </fieldset>
                <fieldset class="field">
                    <legend class="label">Color</legend>
                    <div class="swatches">${swatches}</div>
                </fieldset>
                ${profileError ? `<p class="error" role="alert">${esc(profileError)}</p>` : ""}
                <div class="row">
                    <button class="btn" type="submit" ${profileSaving ? "disabled" : ""}>${profileSaving ? "Saving…" : "Save profile"}</button>
                    <button class="btn btn-secondary" type="button" data-action="cancelProfile">Cancel</button>
                </div>
                <p class="muted small">${me.github
                ? `Signed in with GitHub as @${esc(me.github)}. <button class="btn-link" data-action="signOut">Sign out</button>`
                : `Guest profiles live in this VS Code install. Reinstall or wipe it and this profile is gone. <button class="btn-link" data-action="signInWithGitHub">Sign in with GitHub</button> to keep it.`}</p>
            </form>
        </section>`;
    }

    function renderInJam() {
        const jam = state.jam;
        let status;
        if (state.connection === "connected") {
            status = `<span class="dot dot-on" aria-hidden="true"></span><span>In this jam for <span id="session-time">${formatDuration(Date.now() - (state.connectedAt || Date.now()))}</span></span>`;
        } else if (state.connection === "connecting") {
            status = `<span class="dot dot-wait" aria-hidden="true"></span><span>Connecting…</span>`;
        } else {
            status = `<span class="dot dot-off" aria-hidden="true"></span><span>Offline. Edits here won't sync until you reconnect.</span>`;
        }

        const online = state.connection === "connected" ? state.online : [];
        const stack = online.slice(0, 6).map((/** @type {any} */ u) => avatar(u, "sm")).join("");
        const extra = online.length > 6 ? `<span class="avatar avatar-sm avatar-more">+${online.length - 6}</span>` : "";
        const people = online.map((/** @type {any} */ u) => `
            <li class="person">
                ${avatar(u, "sm")}
                <span class="person-name">${esc(u.name)}</span>
                ${u.id === state.me?.id ? `<span class="muted small">you</span>` : ""}
            </li>`).join("");

        return `
        <section class="section jam">
            <div class="jam-head">
                <h2 class="jam-name">${esc(jam.name)}</h2>
                ${online.length ? `<div class="stack" aria-label="${online.length} online">${stack}${extra}</div>` : ""}
            </div>
            <p class="status small">${status}</p>
            ${state.connection === "disconnected" ? `<button class="btn" data-action="reconnect">Reconnect</button>` : ""}
        </section>

        ${online.length ? `
        <section class="section">
            <h3 class="heading">Online <span class="muted">${online.length}</span></h3>
            <ul class="people">${people}</ul>
        </section>` : ""}

        <section class="section">
            <h3 class="heading">Invite code</h3>
            <div class="invite">
                <code class="code">${esc(jam.inviteCode)}</code>
                <button class="btn btn-secondary" data-action="copyInviteCode">Copy</button>
            </div>
            <p class="muted small">Anyone with this code can join and edit.</p>
        </section>

        <section class="section">
            <button class="btn btn-secondary btn-block" data-action="leaveJam">Leave jam</button>
            <p class="muted small">Your files stay in this folder. They just stop syncing.</p>
        </section>`;
    }

    function renderStart() {
        let start;
        if (!state.folderName) {
            start = `
            <section class="section">
                <h2 class="heading">Start jamming</h2>
                <p class="muted">Open a folder first. A new jam shares that folder; a jam you join syncs into it.</p>
                <button class="btn btn-block" data-action="openFolder">Open folder</button>
            </section>`;
        } else {
            const code = drafts["join-code"] ?? "";
            start = `
            <section class="section">
                <h2 class="heading">Start jamming</h2>
                <button class="btn btn-block" data-action="createJam">Create jam from “${esc(state.folderName)}”</button>
            </section>
            <section class="section">
                <form class="form" id="join-form" novalidate>
                    <label class="field">
                        <span class="label">Join with an invite code</span>
                        <div class="row row-tight">
                            <input id="join-code" class="input mono" type="text" value="${esc(code)}" placeholder="k7q2-x9mf" autocomplete="off" spellcheck="false">
                            <button class="btn" type="submit" ${joining ? "disabled" : ""}>${joining ? "Joining…" : "Join"}</button>
                        </div>
                    </label>
                    ${joinError ? `<p class="error" role="alert">${esc(joinError)}</p>` : ""}
                </form>
            </section>`;
        }
        return start + renderMyJams();
    }

    function renderMyJams() {
        let body;
        if (state.myJams === null) {
            body = `<p class="muted small">Loading…</p>`;
        } else if (state.myJams.length === 0) {
            body = `<p class="muted small">Jams you create or join show up here.</p>`;
        } else {
            body = `<ul class="jams">${state.myJams.map((/** @type {any} */ j) => {
                const who = j.online.length ? `<span class="live">${j.online.length} online</span>` : `active ${formatAgo(j.lastActive)}`;
                return `
                <li>
                    <button class="jam-item" data-action="openJam" data-jam="${esc(j.jamId)}" title="Open ${esc(j.name)}">
                        <span class="jam-item-name">${esc(j.name)}</span>
                        <span class="muted small">${j.role === "owner" ? "Yours" : "Joined"}, ${who}</span>
                    </button>
                </li>`;
            }).join("")}</ul>`;
        }
        return `
        <section class="section">
            <div class="heading-row">
                <h3 class="heading">Your jams</h3>
                <button class="btn-link small" data-action="refreshJams">Refresh</button>
            </div>
            ${body}
        </section>`;
    }

    function render() {
        if (!state) { app.innerHTML = ""; return; }

        const active = /** @type {HTMLInputElement | null} */ (document.activeElement);
        const focusId = active && active.id ? active.id : null;
        const sel = active && focusId && "selectionStart" in active ? [active.selectionStart, active.selectionEnd] : null;

        let html;
        if (!state.me && !state.serverReachable) html = renderUnreachable();
        else html = renderProfile() + (state.jam ? renderInJam() : renderStart());
        html += `<footer class="footer"><button class="btn-link small" data-action="openSettings">Extension settings</button></footer>`;
        app.innerHTML = html;
        applyPersonColors();

        if (focusId) {
            const el = /** @type {HTMLInputElement | null} */ (document.getElementById(focusId));
            if (el) {
                el.focus();
                if (sel && el.setSelectionRange) { try { el.setSelectionRange(sel[0], sel[1]); } catch { } }
            }
        }
    }

    function applyPersonColors() {
        for (const el of app.querySelectorAll("[data-person]")) {
            const color = /** @type {HTMLElement} */ (el).dataset.person || "";
            if (HEX.test(color)) /** @type {HTMLElement} */ (el).style.setProperty("--person", color);
        }
    }

    function tick() {
        const el = document.getElementById("session-time");
        if (el && state?.connectedAt) el.textContent = formatDuration(Date.now() - state.connectedAt);
    }
    setInterval(tick, 15000);

    app.addEventListener("input", (e) => {
        const t = /** @type {HTMLInputElement} */ (e.target);
        if (t.id) drafts[t.id] = t.value;
        if (t.name === "profile-color") drafts["profile-color"] = t.value;
        if (editingProfile && (t.id === "profile-name" || t.name === "profile-color")) {
            profileError = "";
            render();
        }
        if (t.id === "join-code" && joinError) { joinError = ""; render(); }
    });

    app.addEventListener("click", (e) => {
        const btn = /** @type {HTMLElement | null} */ ((/** @type {HTMLElement} */ (e.target)).closest("[data-action]"));
        if (!btn) return;
        const action = btn.dataset.action;
        switch (action) {
            case "editProfile":
                editingProfile = true; profileError = "";
                delete drafts["profile-name"]; delete drafts["profile-emoji"]; delete drafts["profile-color"];
                render();
                document.getElementById("profile-name")?.focus();
                return;
            case "pickEmoji":
                drafts["profile-emoji"] = btn.dataset.emoji || "";
                profileError = "";
                render();
                return;
            case "cancelProfile":
                editingProfile = false; profileError = ""; render();
                return;
            case "openJam":
                vscode.postMessage({ type: "openJam", jamId: btn.dataset.jam });
                return;
            default:
                vscode.postMessage({ type: action });
        }
    });

    app.addEventListener("submit", (e) => {
        e.preventDefault();
        const form = /** @type {HTMLFormElement} */ (e.target);

        if (form.id === "join-form") {
            const code = (drafts["join-code"] ?? "").trim();
            if (!code) { joinError = "Paste the invite code a friend sent you."; render(); return; }
            joining = true; joinError = ""; render();
            vscode.postMessage({ type: "joinJam", code });
            return;
        }

        if (form.id === "profile-form") {
            const me = state.me;
            const name = (drafts["profile-name"] ?? (me.name === "Guest" ? "" : me.name)).trim();
            const emoji = drafts["profile-emoji"] ?? (me.avatar || state.emojis[0]);
            const color = drafts["profile-color"] ?? me.color;
            if (!name) { profileError = "Enter a name."; render(); return; }
            profileSaving = true; profileError = ""; render();
            vscode.postMessage({ type: "saveProfile", name, color, avatar: emoji });
        }
    });

    window.addEventListener("message", (e) => {
        const msg = e.data;
        if (msg.type === "state") {
            state = msg.state;
            render();
        } else if (msg.type === "editProfile") {
            editingProfile = true; render();
            document.getElementById("profile-name")?.focus();
        } else if (msg.type === "profileResult") {
            profileSaving = false;
            if (msg.error) profileError = msg.error;
            else { editingProfile = false; delete drafts["profile-name"]; delete drafts["profile-emoji"]; delete drafts["profile-color"]; }
            render();
        } else if (msg.type === "joinResult") {
            joining = false;
            joinError = msg.error || "";
            if (msg.ok) delete drafts["join-code"];
            render();
        }
    });

    vscode.postMessage({ type: "ready" });
})();