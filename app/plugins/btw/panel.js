// A side question's tab (`panel.tsx`): the question as a prompt with its agent, model and time,
// then Working while it runs, the answer as a reply with Copy and its agent, model and duration,
// or why it failed, with Retry on the last; follow-ups follow in order, with a reply field at the
// bottom once the chat has a topic. Its label in the strip is the question beside the comment icon.

const ui = require("@opencode/ui");
const machine = require("./machine");

const panel = {};

// `md:max-w-session`: the timeline's width.
const SESSION_W = 744;
// A prompt bubble's widest (`min(82%, 64ch)` at 14 pt Inter, as the timeline's).
const BUBBLE_MAX = 565;

function capitalize(s) {
    if (s == null || s === "") {
        return "";
    }
    return s.slice(0, 1).toUpperCase() + s.slice(1);
}

// The model's name in the catalog (else its id), with a variant other than default after it.
function modelLabel(env, m) {
    if (m == null) {
        return "";
    }
    const name = env.Models.Get(m.providerID, m.id).modelName || m.id;
    if (m.variant == null || m.variant === "" || m.variant === "default") {
        return name;
    }
    return env.I18n.T("modelVariant", { model: name, variant: capitalize(m.variant) });
}

const LABEL_ICON = Object.freeze({ size: 16, color: "text-muted" });
const LABEL_TEXT = Object.freeze({
    size: 13,
    weight: "regular",
    lineHeight: 20,
    color: "text-muted",
    truncate: true,
    shrink: true,
    minW: 0,
});

panel.label = function (env, view, props) {
    const id = props.instance ?? "";
    const title =
        machine.tab(env.state, env.saved(props.sessionId), props.sessionId, id) ??
        env.I18n.T("tab.title");
    // A label of its own keeps the trigger's ink, selected or not (`flex items-center gap-1.5`).
    const unread = env.unread(props.sessionId, id);
    return view.Memo(`btw-label-${id}`, unread ? `${title}\n` : title, () => {
        const children = [
            ui.icon("comment", LABEL_ICON),
            ui.text(title, LABEL_TEXT),
        ];
        if (unread) {
            // `size-1.5 shrink-0 rounded-full bg-v2-state-fg-info`, named for a reader.
            children.push(
                ui.box({
                    role: "img",
                    label: env.I18n.T("tab.unread"),
                    w: 6,
                    h: 6,
                    radius: 3,
                    fill: "status-info",
                })
            );
        }
        return ui.row({ shrink: true, minW: 0, gap: 6, align: "center" }, children);
    });
};

// Desktop's `IconButton size="normal" variant="ghost-muted"` with the copy glyph (a check once
// copied) at 14, its tooltip above.
const COPY = Object.freeze({
    role: "button",
    helpSide: "top",
    w: 24,
    h: 24,
    center: true,
    radius: 6,
    hover: "surface-hover",
    press: "surface-press",
    hoverTransition: "instant",
});
const COPY_ICON = Object.freeze({ size: 14, color: "icon-weak" });

// `COPY_FEEDBACK_MS`: how long the check and "Copied" stay after a press.
const COPIED_S = 2;
// Each mark's press, so a press again restarts its time.
const presses = {};

// Marks chat `id`'s `field` Copy as having copied `text` for `COPIED_S` (`createCopyFeedback`).
function markCopied(env, id, field, text) {
    const m = env.copied[id] || {};
    m[field] = text;
    env.copied[id] = m;
    const slot = `${id}/${field}`;
    const press = (presses[slot] ?? 0) + 1;
    presses[slot] = press;
    env.refresh();
    task.delay(COPIED_S, () => {
        const now = env.copied[id];
        if (presses[slot] !== press || now == null) {
            return;
        }
        now[field] = null;
        env.refresh();
    });
}

function copyButton(key, copied, tip, onPress) {
    // `forceOpen`: "Copied" stays up while the check shows, though the press hid the tooltip.
    return ui.row(COPY, { key, label: tip, help: tip, helpOpen: copied, onPress }, [
        ui.icon(copied ? "check" : "outline-copy", COPY_ICON),
    ]);
}

// Props every use shares, frozen: the host decodes a frozen object once and copies the node.
const META = Object.freeze({
    size: 12,
    weight: "regular",
    lineHeight: 18,
    tracking: 0.05,
    color: "text-faint",
    noWrap: true,
});
const META_CUT = Object.freeze({
    size: 12,
    weight: "regular",
    lineHeight: 18,
    tracking: 0.05,
    color: "text-faint",
    noWrap: true,
    truncate: true,
    shrink: true,
    minW: 0,
});
const QUESTION = Object.freeze({
    size: 14,
    weight: "regular",
    lineHeight: 21,
    color: "text-chrome",
    wrap: true,
    selectable: true,
    // `user-message-text` is `dir="auto"`: a question in Arabic reads from the right.
    dir: "auto",
});

const PROMPT_ROW = Object.freeze({ w: "full", justify: "end" });
// Matches the timeline's user bubble container (`min(82%, 64ch)`, `message-part.css`).
const BUBBLE_SLOT = Object.freeze({ w: "82%", justify: "end" });
const PROMPT = Object.freeze({ w: "full", align: "end", hoverGroup: true });
const BUBBLE = Object.freeze({
    key: "btw-question",
    maxW: BUBBLE_MAX,
    shrink: true,
    px: 12,
    py: 8,
    radius: 10,
    fill: "surface-2",
});
const PROMPT_FOOTER = Object.freeze({
    key: "btw-question-footer",
    w: "full",
    h: 20,
    mt: 8,
    gap: 8,
    align: "center",
    revealOnHover: true,
});
const PROMPT_META = Object.freeze({ key: "btw-question-meta", minW: 0, shrink: true, align: "center" });
const ANSWER = Object.freeze({ w: "full", mt: 24, hoverGroup: true });
const ANSWER_COPY = Object.freeze({ ml: -2 });
const ANSWER_FOOTER = Object.freeze({
    key: "btw-answer-footer",
    h: 20,
    mt: 8,
    gap: 4,
    align: "center",
    revealOnHover: true,
});
const PANEL = Object.freeze({ key: "session-btw-panel", w: "full", h: "full", fill: "bg-base" });
const SCROLL = Object.freeze({
    key: "btw-scroll",
    w: "full",
    grow: 1,
    minH: 0,
    scrollY: true,
    align: "center",
    stickBottom: true,
});
const CONTENT = Object.freeze({ key: "btw-content", w: "full", maxW: SESSION_W, px: 24, pt: 24, pb: 32 });
const WORKING = Object.freeze({ key: "btw-working", role: "status", h: 36, pt: 12, align: "center" });
const REPLY_ROW = Object.freeze({ key: "btw-reply-row", w: "full", justify: "center", shrink: false });
const REPLY = Object.freeze({ w: "full", maxW: SESSION_W, px: 24, py: 12 });
const WORKING_TEXT = Object.freeze({ size: 13, weight: "medium", lineHeight: 16 });

function meta(words, truncate) {
    return ui.text(words, truncate ? META_CUT : META);
}

// The question (`user-message`): its bubble at the end, and under it, while hovered, its agent,
// model and time with Copy message.
function prompt(env, view, id, index, question, agent, model, stamp) {
    const I18n = env.I18n;
    const field = `question-${index}`;
    const marks = env.copied[id];
    const copied = marks != null && marks[field] === question;
    const parts = [];
    for (const s of [agent, model]) {
        if (s !== "") {
            parts.push(s);
        }
    }
    const userMeta = parts.join("\u00a0\u00b7\u00a0");
    const line = [];
    if (userMeta !== "") {
        line.push(meta(userMeta, true));
    }
    if (userMeta !== "" && stamp !== "") {
        line.push(meta("\u00a0\u00b7\u00a0"));
    }
    if (stamp !== "") {
        line.push(meta(stamp));
    }
    const tip = I18n.T(copied ? "copied" : "copyMessage");
    // Column container lets wrapped text constrain along the cross axis (matching
    // `session-view`'s `user_bubble`), whereas a `row` keeps non-shrinking text on one line.
    return ui.col(PROMPT, { key: `btw-prompt-${id}-${index}`, mt: index === 0 ? 0 : 24 }, [
        ui.row(PROMPT_ROW, [
            ui.row(BUBBLE_SLOT, [
                ui.col(BUBBLE, [ui.text(question, QUESTION)]),
            ]),
        ]),
        ui.row(PROMPT_FOOTER, [
            ui.spacer(),
            ui.row(PROMPT_META, line),
            copyButton(
                "btw-copy-question",
                copied,
                tip,
                () => {
                    env.System.CopyText(question);
                    markCopied(env, id, field, question);
                }
            ),
        ]),
    ]);
}

// The answer (`text-part`): Markdown at 14, and under it, while hovered, Copy answer with its
// agent, model and duration.
function answered(env, view, id, index, answer, agent, model, duration) {
    const I18n = env.I18n;
    const field = `answer-${index}`;
    const marks = env.copied[id];
    const copied = marks != null && marks[field] === answer;
    let dur = "";
    if (duration != null && duration >= 0) {
        const total = Math.round(duration / 1000);
        dur =
            total < 60
                ? I18n.T("duration.seconds", { count: I18n.Number(total) })
                : I18n.T("duration.minutesSeconds", {
                      minutes: I18n.Number(Math.floor(total / 60)),
                      seconds: I18n.Number(total % 60),
                  });
    }
    const parts = [];
    for (const s of [agent, model, dur]) {
        if (s !== "") {
            parts.push(s);
        }
    }
    const footer = [
        ui.box(ANSWER_COPY, [
            copyButton(
                "btw-copy-answer",
                copied,
                I18n.T(copied ? "copied" : "copy"),
                () => {
                    env.System.CopyText(answer);
                    markCopied(env, id, field, answer);
                }
            ),
        ]),
    ];
    if (parts.length > 0) {
        footer.push(meta(parts.join(" \u00b7 "), true));
    }
    return ui.col(ANSWER, { key: `btw-answer-${index}` }, [
        ui.markdown({ source: answer, lineHeight: 25.2, w: "full" }),
        ui.row(ANSWER_FOOTER, footer),
    ]);
}

// Why it failed, and on the last turn Retry (`flex flex-col items-start gap-3 pt-4`).
function failed(env, view, session, id, index, failure, last) {
    const I18n = env.I18n;
    let detail = null;
    if (failure.reason === "empty") {
        detail = I18n.T("error.empty");
    } else if (failure.reason === "error") {
        detail = failure.message;
    }
    const words = [
        ui.text(I18n.T("error"), { size: 13, weight: "regular", lineHeight: 19.5, color: "text-weak" }),
    ];
    if (detail) {
        words.push(
            ui.text(detail, { size: 12, weight: "regular", lineHeight: 18, color: "text-weak", wrap: true })
        );
    }
    const retry = () =>
        ui.row({}, [
            ui.button({
                key: "btw-retry",
                text: I18n.T("retry"),
                variant: "outline",
                size: "small",
                onPress: () => {
                    env.retry(session, id);
                },
            }),
        ]);
    return ui.col({ key: `btw-failed-${index}`, w: "full", gap: 12, pt: 16 }, [
        ui.col({ gap: 4 }, words),
        last && retry(),
    ].filter(Boolean));
}

panel.render = function (env, view, props) {
    const session = props.sessionId;
    const id = props.instance ?? "";
    const chat = machine.view(env.state, env.saved(session), session, id);
    const body = [];
    let reply = null;
    if (chat) {
        const info = chat.info;
        const agent = capitalize(info.agent);
        const model = modelLabel(env, info.model);
        const look = `${env.Theme.Current().id}:${env.Theme.IsDark()}:${env.I18n.Locale().id}`;
        const marks = env.copied[id];
        for (let i = 0; i < chat.turns.length; i++) {
            const turn = chat.turns[i];
            const question = turn.question;
            const phase = turn.status;
            const stamp = turn.created != null ? env.I18n.Date(turn.created, "time") : "";
            // The question and the answer are each built again only when what they show changes:
            // copying one keeps the other.
            const asked = marks != null && marks[`question-${i}`] === question;
            body.push(
                view.Memo(`btw-prompt-${id}-${i}`, `${question}:${agent}:${model}:${stamp}:${asked}:${look}`, () => {
                    return prompt(env, view, id, i, question, agent, model, stamp);
                })
            );
            if (phase.kind === "running") {
                body.push(ui.row(WORKING, [ui.shimmer(env.I18n.T("working"), WORKING_TEXT)]));
            } else if (phase.kind === "failed") {
                body.push(failed(env, view, session, id, i, phase.failure, i === chat.turns.length - 1));
            } else if (phase.kind === "answered") {
                const answer = phase.answer;
                const duration = phase.duration;
                const took = marks != null && marks[`answer-${i}`] === answer;
                body.push(
                    view.Memo(`btw-answer-${id}-${i}`, `${answer}:${agent}:${model}:${duration}:${took}:${look}`, () => {
                        return answered(env, view, id, i, answer, agent, model, duration);
                    })
                );
            }
        }
        if (chat.topic) {
            const editor = env.editor(id);
            const busy = chat.turns[chat.turns.length - 1].status.kind === "running";
            reply = ui.row(REPLY_ROW, [
                ui.col(REPLY, [
                    ui.field({
                        key: "btw-reply",
                        editor,
                        placeholder: env.I18n.T("reply.placeholder"),
                        onSubmit: () => {
                            const text = editor.Text().trim();
                            // While a turn runs the text stays for later.
                            if (busy || text === "") {
                                return;
                            }
                            env.follow(session, id, text);
                            editor.SetText("");
                        },
                    }),
                ]),
            ]);
        }
    }
    return ui.col(PANEL, [
        ui.col(SCROLL, [
            ui.col(CONTENT, body),
        ]),
        reply,
    ].filter(Boolean));
};

module.exports = panel;
