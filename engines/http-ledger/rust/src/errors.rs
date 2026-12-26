use std::fmt;

#[derive(Debug)]
pub enum Phase1Error {
    Invalid(String),
    Policy(String),
    InvalidState(String),
    NotFound(String),
    Db(rusqlite::Error),
}

impl fmt::Display for Phase1Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(msg) => write!(f, "invalid input: {msg}"),
            Self::Policy(msg) => write!(f, "policy error: {msg}"),
            Self::InvalidState(msg) => write!(f, "invalid state: {msg}"),
            Self::NotFound(msg) => write!(f, "not found: {msg}"),
            Self::Db(err) => write!(f, "database error: {err}"),
        }
    }
}

impl std::error::Error for Phase1Error {}

impl From<rusqlite::Error> for Phase1Error {
    fn from(value: rusqlite::Error) -> Self {
        Self::Db(value)
    }
}