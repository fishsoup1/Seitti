use serde::{Deserialize, Serialize};

use crate::backend::ItemStateRow;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct QueueProgress {
    pub total: u32,
    pub pending: u32,
    pub leased: u32,
    pub committed: u32,
    pub failed: u32,
    pub blocked: u32,
    pub needs_human: u32,
    pub other: u32,
    pub processed: u32,
    pub processed_percent: u32,
}

impl QueueProgress {
    fn record(&mut self, state: &str) {
        match state {
            "pending" => self.pending += 1,
            "leased" => self.leased += 1,
            "committed" => self.committed += 1,
            "failed" => self.failed += 1,
            "blocked" => self.blocked += 1,
            "needs_human" => self.needs_human += 1,
            _ => self.other += 1,
        }
    }

    fn finalize(&mut self) {
        self.total = self.pending
            + self.leased
            + self.committed
            + self.failed
            + self.blocked
            + self.needs_human
            + self.other;
        self.processed = self.committed + self.failed + self.blocked + self.needs_human + self.other;
        self.processed_percent = if self.total == 0 {
            0
        } else {
            ((self.processed as u64 * 100) / self.total as u64) as u32
        };
    }

    fn merge_from(&mut self, other: &QueueProgress) {
        self.pending += other.pending;
        self.leased += other.leased;
        self.committed += other.committed;
        self.failed += other.failed;
        self.blocked += other.blocked;
        self.needs_human += other.needs_human;
        self.other += other.other;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ShardProgress {
    pub shard_id: u32,
    pub shard_count: u32,
    #[serde(flatten)]
    pub queue: QueueProgress,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RunProgress {
    #[serde(flatten)]
    pub queue: QueueProgress,
    pub shards: Vec<ShardProgress>,
}

impl RunProgress {
    pub fn empty(url_count: u32, shard_count: u32) -> Self {
        Self::from_item_states(url_count, shard_count, &[])
    }

    pub fn from_item_states(
        url_count: u32,
        shard_count: u32,
        rows: &[ItemStateRow],
    ) -> Self {
        let shard_count = shard_count.max(1);
        let mut shards: Vec<ShardProgress> = (0..shard_count)
            .map(|shard_id| ShardProgress {
                shard_id,
                shard_count,
                queue: QueueProgress::default(),
            })
            .collect();
        // Seed expected item counts so an empty partial ledger still reports the fixed plan.
        for index in 0..url_count {
            let shard_id = index % shard_count;
            shards[shard_id as usize].queue.pending += 1;
        }
        let mut seen_indices = vec![false; url_count as usize];
        for row in rows {
            if row.input_index >= url_count || seen_indices[row.input_index as usize] {
                continue;
            }
            seen_indices[row.input_index as usize] = true;
            let shard_id = row.input_index % shard_count;
            shards[shard_id as usize].queue.pending =
                shards[shard_id as usize].queue.pending.saturating_sub(1);
            shards[shard_id as usize].queue.record(&row.state);
        }
        let mut total_queue = QueueProgress::default();
        for shard in &mut shards {
            shard.queue.finalize();
            total_queue.merge_from(&shard.queue);
        }
        total_queue.finalize();
        Self {
            queue: total_queue,
            shards,
        }
    }
}

pub fn shard_owner(input_index: u32, shard_count: u32) -> u32 {
    input_index % shard_count.max(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_round_robin_shards_match_queue_totals() {
        let rows = vec![
            ItemStateRow { input_index: 0, state: "committed".into() },
            ItemStateRow { input_index: 1, state: "leased".into() },
            ItemStateRow { input_index: 2, state: "failed".into() },
            ItemStateRow { input_index: 3, state: "pending".into() },
            ItemStateRow { input_index: 4, state: "committed".into() },
        ];
        let progress = RunProgress::from_item_states(5, 3, &rows);
        assert_eq!(progress.queue.total, 5);
        assert_eq!(progress.queue.committed, 2);
        assert_eq!(progress.queue.failed, 1);
        assert_eq!(progress.queue.leased, 1);
        assert_eq!(progress.queue.pending, 1);
        assert_eq!(progress.queue.processed, 3);
        assert_eq!(progress.queue.processed_percent, 60);
        assert_eq!(progress.shards.len(), 3);
        assert_eq!(progress.shards[0].queue.total, 2);
        assert_eq!(progress.shards[1].queue.total, 2);
        assert_eq!(progress.shards[2].queue.total, 1);
        assert_eq!(progress.shards[1].queue.leased, 1);
        assert_eq!(shard_owner(4, 3), 1);
    }

    #[test]
    fn empty_partial_ledger_reports_plan_as_pending() {
        let progress = RunProgress::from_item_states(4, 2, &[]);
        assert_eq!(progress.queue.pending, 4);
        assert_eq!(progress.queue.total, 4);
        assert_eq!(progress.shards[0].queue.pending, 2);
        assert_eq!(progress.shards[1].queue.pending, 2);
    }
}