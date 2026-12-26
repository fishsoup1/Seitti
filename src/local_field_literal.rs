const BAD: &[&str] = &[
    "credential","password","passwd","username","account","cookie","session","token","secret",
    "apikey","api key","api_key","api-key","api.key",
    "privatekey","private key","private_key","private-key","private.key",
    "密钥","密码","凭据","口令","账号","帐号","账户","验证码",
];

pub(super) fn bad(s: &str) -> bool {
    let low = s.to_ascii_lowercase();
    BAD.iter().any(|p| low.contains(*p))
}

fn base(c: char) -> bool {
    c.is_ascii_alphanumeric() || ('\u{3400}'..='\u{9fff}').contains(&c)
}

pub fn local_name(s: &str) -> bool {
    let n = s.chars().count();
    n >= 1 && n <= 48
        && !s.starts_with(' ') && !s.ends_with(' ')
        && s.chars().all(|c| base(c) || matches!(c, ' ' | '_' | '.' | '-' | '（' | '）'))
        && !bad(s)
        && !["constructor", "prototype", "__proto__"].iter().any(|w| s.eq_ignore_ascii_case(*w))
}

pub fn local_literal(s: &str) -> bool {
    s.chars().count() <= 40
        && s.chars().all(|c| base(c) || matches!(c,
            ' ' | '_' | '-' | '.' | ',' | '，' | '。' | '！' | '？' | '：' | '；'
            | '（' | '）' | '(' | ')' | '【' | '】' | '[' | ']' | '元' | '￥' | '¥' | '—'))
        && !bad(s)
}
