//! The pin glyphs: launcher rows, `/` menu rows and anything else that pins to the header.

use rune::Icon;

pub static PIN: Icon = Icon {
    name: "header-pin",
    view: 16.0,
    body: r#"<path d="M5.5 2.5H10.5M6 2.5V6.5L4 9.5H12L10 6.5V2.5M8 9.5V14" stroke="currentColor" fill="none" stroke-linecap="round" stroke-linejoin="round"/>"#,
};

pub static PINNED: Icon = Icon {
    name: "header-pinned",
    view: 16.0,
    body: r#"<path d="M5.5 2.5H10.5M6 2.5V6.5L4 9.5H12L10 6.5V2.5Z" stroke="currentColor" fill="currentColor" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 9.5V14" stroke="currentColor" stroke-linecap="round"/>"#,
};
