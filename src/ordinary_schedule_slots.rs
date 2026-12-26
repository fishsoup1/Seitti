#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Wait,
    Due { slot: i64, next: i64 },
    Missed { next: i64 },
}

pub fn decide(now: i64, next_due: i64, interval_minutes: u32, grace_ms: i64, restarting: bool) -> Option<Decision> {
    if now <= 0 || next_due <= 0 || !(1..=10080).contains(&interval_minutes) {
        return None;
    }
    let interval = i64::from(interval_minutes).checked_mul(60_000)?;
    if !(0..=10_000).contains(&grace_ms) || grace_ms >= interval {
        return None;
    }
    if now < next_due {
        return Some(Decision::Wait);
    }
    let elapsed = now - next_due;
    let jump = || {
        let periods = elapsed / interval + 1;
        next_due
            .checked_add(periods.checked_mul(interval)?)
            .map(|next| Decision::Missed { next })
    };
    if restarting || elapsed > grace_ms {
        jump()
    } else {
        let next = next_due.checked_add(interval)?;
        Some(Decision::Due { slot: next_due, next })
    }
}

// Independent checks of the delegated pure time arithmetic.
#[cfg(test)]
mod tests{
 use super::*;
 #[test]fn future_due_grace_miss_and_restart(){
  assert_eq!(decide(99999,100000,1,3000,false),Some(Decision::Wait));
  assert_eq!(decide(100000,100000,1,3000,false),Some(Decision::Due{slot:100000,next:160000}));
  assert_eq!(decide(103000,100000,1,3000,false),Some(Decision::Due{slot:100000,next:160000}));
  assert_eq!(decide(103001,100000,1,3000,false),Some(Decision::Missed{next:160000}));
  assert_eq!(decide(100000,100000,1,3000,true),Some(Decision::Missed{next:160000}));
  assert_eq!(decide(280010,100000,1,3000,false),Some(Decision::Missed{next:340000}));
 }
 #[test]fn invalid_and_clock_overflow(){
  for args in [(0,100000,1,0),(1,0,1,0),(1,1,0,0),(1,1,10081,0),(1,1,1,-1),(1,1,1,10001)]{assert_eq!(decide(args.0,args.1,args.2,args.3,false),None)}
  assert_eq!(decide(i64::MAX,i64::MAX,1,0,false),None);
  assert_eq!(decide(i64::MAX,1,10080,0,true),None);
 }
}

