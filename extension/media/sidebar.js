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
    let pictureBusy = false;
    let joinError = "";
    let joining = false;
    /** @type {Record<string, string>} */
    const drafts = {};
    /** @type {Set<string>} */
    const showingAllFiles = new Set();
    const saved = vscode.getState() ?? {};
    let tab = saved.tab === "chat" ? "chat" : "jam";
    /** @type {{ messages: any[], people: Record<string, any>, unread: number }} */
    let chat = { messages: [], people: {}, unread: 0 };
    /** @type {boolean | null} */
    let wasOpen = null;
    let chatHtml = "";
    let stickToEnd = true;
    const chatList = /** @type {HTMLElement} */ (document.getElementById("chat-list"));
    const chatInput = /** @type {HTMLTextAreaElement} */ (document.getElementById("chat-input"));
    const chatSend = /** @type {HTMLButtonElement} */ (document.getElementById("chat-send"));
    const chatError = /** @type {HTMLElement} */ (document.getElementById("chat-error"));
    chatInput.value = saved.message ?? "";
    /** @type {Map<string, number>} */
    const brokenPictures = new Map();

    const PICTURE_SIZE = 128;
    const PICTURE_MAX_FILE = 25 * 1024 * 1024;
    const BROKEN_RETRY_MS = 60000;
    const CHAT_GROUP_MS = 5 * 60000;

    const pictureInput = document.createElement("input");
    pictureInput.type = "file";
    pictureInput.accept = "image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif";
    pictureInput.hidden = true;
    document.body.appendChild(pictureInput);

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

    function pictureUrl(/** @type {string} */ hash) {
        return state.pictures?.[hash] ?? null;
    }

    function githubPictureUrl(/** @type {string} */ login) {
        return `https://github.com/${encodeURIComponent(login)}.png?size=${PICTURE_SIZE}`;
    }

    function isBroken(/** @type {string} */ src) {
        const at = brokenPictures.get(src);
        if (at === undefined) return false;
        if (Date.now() - at < BROKEN_RETRY_MS) return true;
        brokenPictures.delete(src);
        return false;
    }

    /** @param {{name:string,color:string,avatar:string|null,picture?:string|null,pictureSrc?:string|null}} u */
    function avatar(u, size = "md") {
        const glyph = u.avatar || (u.name.trim()[0] || "?").toUpperCase();
        const src = u.pictureSrc !== undefined ? u.pictureSrc : (u.picture ? pictureUrl(u.picture) : null);
        if (src && !isBroken(src)) {
            return `<span class="avatar avatar-${size} avatar-picture" data-person="${esc(u.color)}" data-fallback="${esc(glyph)}"${u.avatar ? "" : ` data-letter="1"`} aria-hidden="true"><img src="${esc(src)}" alt="" draggable="false"></span>`;
        }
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

    function avatarMode(/** @type {any} */ me) {
        return drafts["profile-mode"] ?? (me.picture ? "picture" : "emoji");
    }

    function draftPictureSrc(/** @type {any} */ me) {
        const draft = drafts["profile-picture"];
        if (draft === "github") return me.github ? githubPictureUrl(me.github) : null;
        if (draft) return draft;
        return me.picture ? pictureUrl(me.picture) : null;
    }

    function clearProfileDrafts() {
        for (const key of ["profile-name", "profile-emoji", "profile-color", "profile-mode", "profile-picture"]) delete drafts[key];
    }

    function renderPictureWell(/** @type {any} */ me, /** @type {any} */ preview, /** @type {string|null} */ src) {
        const draft = drafts["profile-picture"];
        let hint;
        if (pictureBusy) hint = "Shrinking your image…";
        else if (draft === "github") hint = "Your GitHub picture. Save to show it to everyone.";
        else if (draft) hint = "Cropped to a square. Save to show it to everyone.";
        else if (src) hint = "This is your current picture.";
        else if (me.picture) hint = "Loading your current picture…";
        else hint = "Any image works. It's cropped to a square and shrunk.";

        const shown = src && !isBroken(src)
            ? avatar({ ...preview, pictureSrc: src }, "xl")
            : `<span class="avatar avatar-xl avatar-empty" aria-hidden="true"></span>`;

        return `
                    <div class="picture-well">
                        ${shown}
                        <div class="picture-actions">
                            <button type="button" id="profile-upload" class="btn btn-secondary" data-action="choosePicture" ${pictureBusy ? "disabled" : ""}>${src ? "Choose another image…" : "Choose image…"}</button>
                            ${me.github && draft !== "github"
                ? `<button type="button" id="profile-github-picture" class="btn-link small" data-action="useGithubPicture">Use my GitHub picture</button>`
                : ""}
                            <p class="muted small">${esc(hint)}</p>
                        </div>
                    </div>`;
    }

    function renderProfileEditor(/** @type {any} */ me) {
        const name = drafts["profile-name"] ?? (me.name === "Guest" ? "" : me.name);
        const emoji = drafts["profile-emoji"] ?? (me.avatar || state.emojis[0]);
        const color = drafts["profile-color"] ?? me.color;
        const mode = avatarMode(me);
        const src = draftPictureSrc(me);
        const preview = { name: name.trim() || "Guest", avatar: emoji, color, pictureSrc: mode === "picture" ? src : null };
        const swatches = state.colors.map((/** @type {string} */ c, /** @type {number} */ i) => `
            <label class="swatch" data-person="${esc(c)}" title="${esc(c)}">
                <input type="radio" id="profile-color-${i}" name="profile-color" value="${esc(c)}" ${c.toLowerCase() === color.toLowerCase() ? "checked" : ""} aria-label="Color ${i + 1}">
                <span></span>
            </label>`).join("");
        const segment = (/** @type {string} */ value, /** @type {string} */ label) => `
                        <button type="button" id="profile-mode-${value}" class="segment${mode === value ? " is-selected" : ""}" role="radio" aria-checked="${mode === value}" data-action="avatarMode" data-mode="${value}">${label}</button>`;
        const emojiGrid = `
                    <div class="emojis" role="radiogroup" aria-label="Emoji">${state.emojis.map((/** @type {string} */ e, /** @type {number} */ i) => `
                        <button type="button" id="profile-emoji-${i}" class="emoji${e === emoji ? " is-selected" : ""}" role="radio" aria-checked="${e === emoji}" data-action="pickEmoji" data-emoji="${esc(e)}" title="${esc(e)}">${esc(e)}</button>`).join("")}
                    </div>`;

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
                    <input id="profile-name" class="input" type="text" maxlength="32" value="${esc(name)}" placeholder="Guest" autocomplete="off">
                </label>
                <fieldset class="field">
                    <legend class="label">Avatar</legend>
                    <div class="segmented" role="radiogroup" aria-label="Avatar type">${segment("emoji", "Emoji")}${segment("picture", "Picture")}
                    </div>
                    ${mode === "picture" ? renderPictureWell(me, preview, src) : emojiGrid}
                </fieldset>
                <fieldset class="field">
                    <legend class="label">Color</legend>
                    <div class="swatches">${swatches}</div>
                </fieldset>
                ${profileError ? `<p class="error" role="alert">${esc(profileError)}</p>` : ""}
                <div class="row">
                    <button class="btn" type="submit" ${profileSaving || pictureBusy ? "disabled" : ""}>${profileSaving ? "Saving…" : "Save profile"}</button>
                    <button class="btn btn-secondary" type="button" data-action="cancelProfile">Cancel</button>
                </div>
                <p class="muted small">${me.github
                ? `Signed in with GitHub as @${esc(me.github)}. <button class="btn-link" data-action="signOut">Sign out</button>`
                : `Guest profiles live in this VS Code install. Reinstall or wipe it and this profile is gone. <button class="btn-link" data-action="signInWithGitHub">Sign in with GitHub</button> to keep it.`}</p>
            </form>
        </section>`;
    }

    const plural = (/** @type {number} */ count, /** @type {string} */ thing) => `${count} ${thing}${count === 1 ? "" : "s"}`;

    const MISSED_FILES = 5;

    function renderLines(/** @type {number} */ added, /** @type {number} */ removed) {
        return [added && `<span class="lines-added">+${added}</span>`, removed && `<span class="lines-removed">−${removed}</span>`].filter(Boolean).join(" ");
    }

    function renderMissed() {
        const { away, changes, people, messages, comments, mentions } = state.missed;
        const file = (/** @type {any} */ f) => {
            const parts = f.path.split("/");
            const name = parts.pop();
            const about = f.was ? `was ${f.was}` : parts.join("/");
            const label = f.state === "changed" ? "" : f.state === "created" ? "new" : "deleted";
            return `
            <li><button class="missed-file" data-action="openMissed" data-file="${esc(f.file)}" title="${esc(f.path)}">
                <span class="missed-name${f.state === "deleted" ? " is-deleted" : ""}">${esc(name)}</span>
                <span class="missed-about muted small">${esc(about)}</span>
                <span class="missed-lines small">${[label, renderLines(f.added, f.removed)].filter(Boolean).join(" ") || (f.was ? "renamed" : "updated")}</span>
            </button></li>`;
        };
        const total = (/** @type {any} */ person, /** @type {"added" | "removed"} */ key) => person.files.reduce((/** @type {number} */ sum, /** @type {any} */ f) => sum + f[key], 0);
        const list = changes.map((/** @type {any} */ person) => {
            const who = people.find((/** @type {any} */ u) => u.id === person.id) ?? { name: "Someone", color: state.colors[0], avatar: null };
            const files = showingAllFiles.has(person.id) ? person.files : person.files.slice(0, MISSED_FILES);
            const hidden = person.files.length - files.length;
            return `
            <div>
                <div class="person">
                    ${avatar(who, "sm")}
                    <span class="person-name">${esc(who.name)}</span>
                    <span class="missed-about muted small">${plural(person.files.length, "file")}</span>
                    <span class="missed-lines small">${renderLines(total(person, "added"), total(person, "removed"))}</span>
                </div>
                <ul class="missed-files">${files.map(file).join("")}</ul>
                ${hidden ? `<button class="btn-link small missed-more" data-action="showAllFiles" data-user="${esc(person.id)}">Show ${hidden} more</button>` : ""}
            </div>`;
        }).join("");
        const extras = [
            comments && `${plural(comments, "new comment")}${mentions ? `, <button class="btn-link small" data-action="openMentions">${mentions} mention${mentions === 1 ? "s" : ""} you</button>` : ""}`,
            messages && plural(messages, "chat message"),
        ].filter(Boolean).join(" · ");
        return `
        <section class="section">
            <div class="heading-row">
                <h2 class="heading">While you were gone <span class="muted">${esc(away)}</span></h2>
                <button class="btn-link small" data-action="hideMissed">Dismiss</button>
            </div>
            ${list}
            ${extras ? `<p class="muted small">${extras}</p>` : ""}
        </section>`;
    }

    function renderInJam() {
        const jam = state.jam;
        const isOwner = state.myRole === "owner";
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
        const onlineIds = new Set(online.map((/** @type {any} */ u) => u.id));
        const members = state.connection === "connected" ? state.members : [];
        const person = (/** @type {any} */ u) => {
            const isOnline = onlineIds.has(u.id);
            const about = [u.id === state.me?.id && "you", u.role, !isOnline && "offline"].filter(Boolean).join(" · ");
            return `
            <li class="person${isOnline ? "" : " is-offline"}">
                ${avatar(u, "sm")}
                <span class="person-name">${esc(u.name)}</span>
                <span class="person-about muted small">${esc(about)}</span>
                <span class="person-file muted small" data-file-of="${esc(u.id)}"></span>
                ${isOnline && u.id !== state.me?.id ? `<button id="follow-${esc(u.id)}" class="btn-link small person-action" data-action="follow" data-user="${state.following === u.id ? "" : esc(u.id)}" aria-label="${state.following === u.id ? "Stop following" : "Follow"} ${esc(u.name)}">${state.following === u.id ? "Stop following" : "Follow"}</button>` : ""}
                ${isOwner && u.id !== state.me?.id ? `<button class="btn-link small person-action" data-action="manageMembers" data-user="${esc(u.id)}" aria-label="Manage ${esc(u.name)}">Manage</button>` : ""}
            </li>`;
        };
        const people = [
            ...members.filter((/** @type {any} */ u) => onlineIds.has(u.id)),
            ...members.filter((/** @type {any} */ u) => !onlineIds.has(u.id)),
        ].map(person).join("");

        return `
        <section class="section jam">
            <div class="jam-head">
                <h2 class="jam-name">${esc(jam.name)}</h2>
                ${isOwner ? `<button class="btn-link small jam-rename" data-action="renameJam">Rename</button>` : ""}
                ${online.length ? `<div class="stack" aria-label="${online.length} online">${stack}${extra}</div>` : ""}
            </div>
            <p class="status small">${status}</p>
            ${state.myRole === "viewer" ? `<p class="muted small">You're a viewer, so files here are read-only.</p>` : ""}
            ${state.connection === "disconnected" ? `<button class="btn" data-action="reconnect">Reconnect</button>` : ""}
        </section>

        ${members.length ? `
        <section class="section">
            <h3 class="heading">Members <span class="muted">${members.length}</span></h3>
            <ul class="people">${people}</ul>
        </section>` : ""}

        <section class="section">
            <h3 class="heading">Invite friends</h3>
            ${jam.locked ? `<p class="muted small">This jam is locked, so nobody new can join.</p>` : `
            <button class="btn btn-block" data-action="copyInviteLink">Copy invite link</button>
            <div class="invite">
                <code class="code">${esc(jam.inviteCode)}</code>
                <button class="btn btn-secondary" data-action="copyInviteCode">Copy code</button>
            </div>
            <p class="muted small">Anyone with the link or code can join and ${jam.defaultRole === "viewer" ? "look, but not edit" : "edit"}.${isOwner ? ` <button class="btn-link small" data-action="chooseDefaultRole">Change</button>` : ""}</p>`}
            ${isOwner ? `
            <div class="row">
                <button class="btn-link small" data-action="toggleLock">${jam.locked ? "Unlock jam" : "Lock jam"}</button>
                <button class="btn-link small" data-action="newInviteCode">New invite code</button>
            </div>` : ""}
        </section>

        <section class="section">
            <button class="btn btn-secondary btn-block" data-action="leaveJam">Leave jam</button>
            <p class="muted small">Your files stay in this folder. They just stop syncing.</p>
            ${isOwner ? `<button class="btn-link small" data-action="deleteJam">Delete jam for everyone</button>` : ""}
        </section>`;
    }

    function renderTabs() {
        const button = (/** @type {string} */ id, /** @type {string} */ label) =>
            `<button id="tab-${id}" class="tab" role="tab" aria-selected="${tab === id}" data-action="tab" data-tab="${id}">${label}</button>`;
        return `<div class="tabs" role="tablist" aria-label="Jamboree">${button("jam", "Jam")}${button("chat", `Chat <span id="chat-unread" class="count"></span>`)}</div>`;
    }

    function showUnread() {
        const count = document.getElementById("chat-unread");
        if (!count) return;
        count.textContent = chat.unread ? String(chat.unread) : "";
        count.title = chat.unread ? `${chat.unread} unread` : "";
    }

    const MAX_REFS = 10;

    function renderBody(/** @type {string} */ body) {
        let refs = 0;
        return esc(body).replace(/`([^`\n]+):(\d{1,7})(?:-(\d{1,7}))?`/g, (whole, path, from, to) => ++refs > MAX_REFS ? whole :
            `<button class="btn-link chat-ref" data-action="openCodeRef" data-path="${path}" data-from="${from}" data-to="${to ?? from}">${path}:${from}${to ? `-${to}` : ""}</button>`);
    }

    function saveView() {
        vscode.setState({ tab, message: chatInput.value });
    }

    function formatTime(/** @type {number} */ at) {
        const date = new Date(at);
        const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        if (date.toDateString() === new Date().toDateString()) return time;
        return `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
    }

    function renderMessages() {
        /** @type {any} */
        let last = null;
        return chat.messages.map((m) => {
            const author = chat.people[m.userId] ?? { name: "Someone", color: state.colors[0], avatar: null };
            const continues = last && !last.system && last.userId === m.userId && m.at - last.at < CHAT_GROUP_MS;
            last = m;
            if (m.system) return `<p class="chat-system muted small" title="${esc(formatTime(m.at))}">${esc(author.name)} ${esc(m.body)}</p>`;
            const body = `<div class="chat-body">${renderBody(m.body)}</div>`;
            if (continues) return body;
            return `<div class="chat-author">${avatar(author, "sm")}<span class="person-name">${esc(author.name)}</span><span class="muted small">${esc(formatTime(m.at))}</span></div>${body}`;
        }).join("") || `<p class="chat-system muted small">No messages yet. Say hi!</p>`;
    }

    function renderChat() {
        const open = !!state.jam && (!!state.me || state.serverReachable) && tab === "chat";
        const opening = open && !document.body.classList.contains("is-chatting");
        document.body.classList.toggle("is-chatting", open);
        showUnread();
        if (open !== wasOpen) {
            wasOpen = open;
            vscode.postMessage({ type: "viewingChat", open });
        }
        if (!open) return;

        const connected = state.connection === "connected";
        chatSend.disabled = !connected;
        chatInput.placeholder = connected ? "Message the jam" : "Offline, reconnecting…";
        if (opening) stickToEnd = true;
        const html = renderMessages();
        if (html !== chatHtml) {
            chatHtml = html;
            chatList.innerHTML = html;
            applyPersonColors();
        }
        if (stickToEnd) chatList.scrollTop = chatList.scrollHeight;
    }

    function renderStart() {
        const code = drafts["join-code"] ?? "";
        return `
            <section class="section">
                <h2 class="heading">Start jamming</h2>
                ${state.folderName
                ? `<button class="btn btn-block" data-action="createJam" data-where="here">Create jam from “${esc(state.folderName)}”</button>
                   <button class="btn-link small" data-action="createJam" data-where="other">or use a different folder…</button>`
                : `<button class="btn btn-block" data-action="createJam">Create a jam</button>`}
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
            </section>` + renderMyJams();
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
        const focusId = active && active.id && app.contains(active) ? active.id : null;
        const sel = active && focusId && "selectionStart" in active ? [active.selectionStart, active.selectionEnd] : null;

        let html;
        if (!state.me && !state.serverReachable) html = renderUnreachable();
        else if (state.jam && tab === "chat") html = renderTabs();
        else html = (state.jam ? renderTabs() : "") + (state.missed ? renderMissed() : "") + renderProfile() + (state.jam ? renderInJam() : renderStart());
        if (!state.jam || tab !== "chat") html += `<footer class="footer"><button class="btn-link small" data-action="openSettings">Extension settings</button></footer>`;
        app.innerHTML = html;
        applyPersonColors();
        showFiles();
        renderChat();

        if (focusId) {
            const el = /** @type {HTMLInputElement | null} */ (document.getElementById(focusId));
            if (el) {
                el.focus();
                if (sel && el.setSelectionRange) { try { el.setSelectionRange(sel[0], sel[1]); } catch { } }
            }
        }
    }

    function showFiles() {
        for (const el of app.querySelectorAll("[data-file-of]")) {
            const path = state.files[/** @type {HTMLElement} */ (el).dataset.fileOf || ""] ?? "";
            el.textContent = path.split("/").pop();
            /** @type {HTMLElement} */ (el).title = path;
        }
    }

    function applyPersonColors() {
        for (const el of document.querySelectorAll("[data-person]")) {
            const color = /** @type {HTMLElement} */ (el).dataset.person || "";
            if (HEX.test(color)) /** @type {HTMLElement} */ (el).style.setProperty("--person", color);
        }
    }

    /** @param {File} file */
    async function shrinkPicture(file) {
        if (file.size > PICTURE_MAX_FILE) throw new Error("That image is over 25 MB. Try a smaller one.");
        /** @type {ImageBitmap} */
        let bitmap;
        try {
            bitmap = await createImageBitmap(file);
        } catch {
            throw new Error("Couldn't read that image. Try a PNG, JPEG, WebP or GIF.");
        }
        try {
            const side = Math.min(bitmap.width, bitmap.height);
            const out = Math.min(PICTURE_SIZE, side);
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = out;
            const ctx = canvas.getContext("2d");
            if (!ctx) throw new Error("Couldn't process that image.");
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = "high";
            ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, out, out);
            const webp = canvas.toDataURL("image/webp", 0.85);
            return webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
        } finally {
            bitmap.close();
        }
    }

    pictureInput.addEventListener("change", async () => {
        const file = pictureInput.files?.[0];
        pictureInput.value = "";
        if (!file || !editingProfile) return;
        pictureBusy = true; profileError = ""; render();
        try {
            drafts["profile-picture"] = await shrinkPicture(file);
            drafts["profile-mode"] = "picture";
        } catch (err) {
            profileError = err instanceof Error ? err.message : String(err);
        }
        pictureBusy = false;
        render();
    });

    document.addEventListener("error", (e) => {
        const img = e.target;
        if (!(img instanceof HTMLImageElement)) return;
        const holder = /** @type {HTMLElement | null} */ (img.closest(".avatar-picture"));
        if (!holder) return;
        brokenPictures.set(img.getAttribute("src") || "", Date.now());
        holder.classList.remove("avatar-picture");
        if (holder.dataset.letter) holder.classList.add("avatar-letter");
        holder.textContent = holder.dataset.fallback || "?";
    }, true);

    function tick() {
        const el = document.getElementById("session-time");
        if (el && state?.connectedAt) el.textContent = formatDuration(Date.now() - state.connectedAt);
    }
    setInterval(tick, 15000);

    chatList.addEventListener("scroll", () => {
        stickToEnd = chatList.scrollHeight - chatList.scrollTop - chatList.clientHeight < 40;
    });

    chatInput.addEventListener("input", () => {
        chatError.textContent = "";
        saveView();
    });

    chatInput.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
        e.preventDefault();
        if (!chatSend.disabled) chatSend.click();
    });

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

    document.addEventListener("click", (e) => {
        const btn = /** @type {HTMLElement | null} */ ((/** @type {HTMLElement} */ (e.target)).closest("[data-action]"));
        if (!btn) return;
        const action = btn.dataset.action;
        switch (action) {
            case "tab":
                tab = btn.dataset.tab === "chat" ? "chat" : "jam";
                saveView();
                render();
                if (tab === "chat") chatInput.focus();
                return;
            case "editProfile":
                editingProfile = true; profileError = "";
                clearProfileDrafts();
                render();
                document.getElementById("profile-name")?.focus();
                return;
            case "pickEmoji":
                drafts["profile-emoji"] = btn.dataset.emoji || "";
                profileError = "";
                render();
                return;
            case "avatarMode":
                drafts["profile-mode"] = btn.dataset.mode === "picture" ? "picture" : "emoji";
                profileError = "";
                render();
                return;
            case "choosePicture":
                pictureInput.click();
                return;
            case "useGithubPicture":
                drafts["profile-picture"] = "github";
                drafts["profile-mode"] = "picture";
                profileError = "";
                render();
                document.getElementById("profile-upload")?.focus();
                return;
            case "cancelProfile":
                editingProfile = false; profileError = ""; clearProfileDrafts(); render();
                return;
            case "showAllFiles":
                showingAllFiles.add(btn.dataset.user || "");
                render();
                return;
            case "openMissed":
                vscode.postMessage({ type: "openMissed", file: btn.dataset.file });
                return;
            case "openCodeRef":
                vscode.postMessage({ type: "openCodeRef", path: btn.dataset.path, from: Number(btn.dataset.from), to: Number(btn.dataset.to) });
                return;
            case "openJam":
                vscode.postMessage({ type: "openJam", jamId: btn.dataset.jam });
                return;
            case "follow":
                vscode.postMessage({ type: "follow", userId: btn.dataset.user || null });
                return;
            case "manageMembers":
                vscode.postMessage({ type: "manageMembers", userId: btn.dataset.user });
                return;
            case "createJam":
                vscode.postMessage({ type: "createJam", where: btn.dataset.where });
                return;
            default:
                vscode.postMessage({ type: action });
        }
    });

    document.addEventListener("submit", (e) => {
        e.preventDefault();
        const form = /** @type {HTMLFormElement} */ (e.target);

        if (form.id === "chat-form") {
            const body = chatInput.value.trim();
            if (!body) return;
            chatInput.value = "";
            chatError.textContent = "";
            stickToEnd = true;
            saveView();
            vscode.postMessage({ type: "sendChat", body });
            return;
        }

        if (form.id === "join-form") {
            const code = (drafts["join-code"] ?? "").trim();
            if (!code) { joinError = "Paste the invite code a friend sent you."; render(); return; }
            joining = true; joinError = ""; render();
            vscode.postMessage({ type: "joinJam", code });
            return;
        }

        if (form.id === "profile-form") {
            if (pictureBusy || profileSaving) return;
            const me = state.me;
            const name = (drafts["profile-name"] ?? (me.name === "Guest" ? "" : me.name)).trim() || "Guest";
            const emoji = drafts["profile-emoji"] ?? (me.avatar || state.emojis[0]);
            const color = drafts["profile-color"] ?? me.color;

            /** @type {string | null | undefined} */
            let picture;
            if (avatarMode(me) === "emoji") {
                picture = me.picture ? null : undefined;
            } else if (drafts["profile-picture"]) {
                picture = drafts["profile-picture"];
            } else if (!me.picture) {
                profileError = "Choose an image first, or switch back to Emoji.";
                render();
                return;
            }

            profileSaving = true; profileError = ""; render();
            /** @type {Record<string, unknown>} */
            const msg = { type: "saveProfile", name, color, avatar: emoji };
            if (picture !== undefined) msg.picture = picture;
            vscode.postMessage(msg);
        }
    });

    window.addEventListener("message", (e) => {
        const msg = e.data;
        if (msg.type === "state") {
            state = msg.state;
            render();
        } else if (msg.type === "files") {
            if (!state) return;
            state.files = msg.files;
            showFiles();
        } else if (msg.type === "chat") {
            chat = msg.chat;
            if (state) renderChat();
        } else if (msg.type === "addToMessage") {
            tab = "chat";
            const before = chatInput.value;
            chatInput.value = `${before}${before && !/\s$/.test(before) ? " " : ""}${msg.text} `;
            saveView();
            render();
            chatInput.focus();
        } else if (msg.type === "showJamTab") {
            tab = "jam";
            saveView();
            render();
            window.scrollTo(0, 0);
        } else if (msg.type === "chatRefused") {
            if (!chatInput.value) chatInput.value = msg.body;
            chatError.textContent = `${msg.error.charAt(0).toUpperCase()}${msg.error.slice(1)}.`;
            saveView();
        } else if (msg.type === "editProfile") {
            if (!editingProfile) clearProfileDrafts();
            tab = "jam";
            saveView();
            editingProfile = true; render();
            document.getElementById("profile-name")?.focus();
        } else if (msg.type === "profileResult") {
            profileSaving = false;
            if (msg.error) profileError = msg.error;
            else { editingProfile = false; clearProfileDrafts(); }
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