// The side questions of every session (`machine.ts`): one chat per tab, a question and its
// follow-ups, each asked once and the last retried on demand. `step` takes an event and returns the
// effects to run against the server and the session store; chats this window never touched are
// read from the store.
//
// A chat is `{ info: { question, agent, model, created }, topic, turns: [{ question, created,
// status }] }`: `info` is what it was asked with, `topic` the server's id for the conversation
// (null until an answer brings one), and each status is `running`, `answered` or `failed`.

const machine = {};

machine.new = function () {
    return { issued: 0, sessions: {} };
};

function live(state, session, id) {
    const chats = state.sessions[session];
    return chats ? (chats[id] ?? null) : null;
}

function put(state, session, id, chat) {
    const chats = state.sessions[session] || {};
    chats[id] = chat;
    state.sessions[session] = chats;
}

function trim(s) {
    return (s || "").trim();
}

// The chat a stored record holds.
function restore(s) {
    const turns = [s, ...(s.followUps || [])].map((t) => {
        let status;
        if (t.answer == null) {
            status = { kind: "failed", failure: { reason: "interrupted" } };
        } else if (trim(t.answer) === "") {
            // Builds before this machine stored a blank reply as the answer.
            status = { kind: "failed", failure: { reason: "empty" } };
        } else {
            status = { kind: "answered", answer: trim(t.answer), duration: t.duration };
        }
        return { question: t.question, created: t.created, status };
    });
    return {
        info: { question: s.question, created: s.created, agent: s.agent, model: s.model },
        topic: s.topic || null,
        turns,
    };
}

// The chat with its last turn's status replaced.
function settled(chat, status) {
    const turns = chat.turns.slice();
    turns[turns.length - 1] = { ...turns[turns.length - 1], status };
    return { ...chat, turns };
}

// The chat whose last turn is running `attempt`, if it still is.
function running(state, session, id, attempt) {
    const c = live(state, session, id);
    if (c) {
        const status = c.turns[c.turns.length - 1].status;
        if (status.kind === "running" && status.attempt === attempt) {
            return c;
        }
    }
    return null;
}

machine.step = function (state, event) {
    if (event.type === "asked") {
        const question = trim(event.info.question);
        if (question === "" || live(state, event.session, event.id)) {
            return [];
        }
        state.issued += 1;
        const attempt = state.issued;
        const info = { ...event.info, question };
        const started = info.created ?? 0;
        put(state, event.session, event.id, {
            info,
            topic: null,
            turns: [{ question, created: info.created, status: { kind: "running", attempt, started } }],
        });
        return [
            { type: "persist-question", id: event.id, info },
            { type: "open-tab", id: event.id },
            { type: "generate", id: event.id, attempt, question, topic: null },
        ];
    } else if (event.type === "followed") {
        const question = trim(event.question);
        const c = live(state, event.session, event.id) || (event.saved ? restore(event.saved) : null);
        if (question === "" || !c || !c.topic || c.turns[c.turns.length - 1].status.kind === "running") {
            return [];
        }
        state.issued += 1;
        const attempt = state.issued;
        const turn = { question, created: event.now, status: { kind: "running", attempt, started: event.now } };
        put(state, event.session, event.id, { ...c, turns: [...c.turns, turn] });
        return [
            { type: "persist-followup", id: event.id, question, created: event.now },
            { type: "generate", id: event.id, attempt, question, topic: c.topic },
        ];
    } else if (event.type === "retried") {
        // A stored chat this window never asked (one restored after a reload) is retryable too.
        const c = live(state, event.session, event.id) || (event.saved ? restore(event.saved) : null);
        if (!c || c.turns[c.turns.length - 1].status.kind !== "failed") {
            return [];
        }
        const info = { ...c.info };
        state.issued += 1;
        const attempt = state.issued;
        if (event.agent && event.agent !== "") {
            info.agent = event.agent;
        }
        info.model = event.model ?? info.model;
        put(state, event.session, event.id, settled({ ...c, info }, { kind: "running", attempt, started: event.now }));
        const question = c.turns[c.turns.length - 1].question;
        return [{ type: "generate", id: event.id, attempt, question, topic: c.topic }];
    } else if (event.type === "succeeded") {
        const c = running(state, event.session, event.id, event.attempt);
        if (!c) {
            return [];
        }
        const answer = trim(event.text);
        // A reply without visible text is a failure the user can retry, not an empty answer.
        if (answer === "") {
            put(state, event.session, event.id, settled(c, { kind: "failed", failure: { reason: "empty" } }));
            return [];
        }
        const turn = c.turns.length - 1;
        const duration = Math.max(event.now - c.turns[turn].status.started, 0);
        const topic = event.topic || c.topic;
        put(state, event.session, event.id, settled({ ...c, topic }, { kind: "answered", answer, duration }));
        return [
            {
                type: "persist-answer",
                id: event.id,
                turn,
                answer,
                duration,
                topic,
                agent: c.info.agent,
                model: c.info.model,
            },
        ];
    } else if (event.type === "failed") {
        const c = running(state, event.session, event.id, event.attempt);
        if (c) {
            put(state, event.session, event.id, settled(c, { kind: "failed", failure: event.failure }));
        }
        return [];
    }
    // A request still running answers into no chat (its attempt is gone), so it needs no abort.
    const chats = state.sessions[event.session];
    if (chats) {
        delete chats[event.id];
        if (Object.keys(chats).length === 0) {
            delete state.sessions[event.session];
        }
    }
    return [{ type: "delete-chat", id: event.id }];
};

function find(saved, id) {
    for (const s of saved) {
        if (s.id === id) {
            return s;
        }
    }
    return null;
}

machine.find = find;

// The question `id`'s tab shows: the live chat's, else the stored one's; null when it has none.
machine.tab = function (state, saved, session, id) {
    const c = live(state, session, id);
    if (c) {
        return c.info.question;
    }
    const s = find(saved, id);
    return s ? s.question : null;
};

// What `id`'s panel shows: the live chat, else the stored one; null when there is neither.
machine.view = function (state, saved, session, id) {
    const c = live(state, session, id);
    if (c) {
        return c;
    }
    const s = find(saved, id);
    return s ? restore(s) : null;
};

module.exports = machine;
