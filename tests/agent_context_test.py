"""Offline prompt regressions. No network, credentials, or model required."""
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import ai_agent_driver as agent
from ai_agent_context import conversation_prompt, planning_prompt


class AgentContextTest(unittest.TestCase):
    def test_planning_reserves_output_and_keeps_diagnostic(self):
        system = "规则" * 100
        prompt = planning_prompt({"contextWindow": 2048}, system, "GOAL: 商品名称和价格", "价格未命中",
                                 "工具" * 500, "接口" * 400, "商品" * 2000, "网络" * 500, agent._estimate_tokens)
        self.assertLessEqual(agent._estimate_tokens(system + prompt), 1536)
        for text in ("GOAL: 商品名称和价格", "价格未命中", "接口", "REDACTED_DOM:", "商品", "网络"):
            self.assertIn(text, prompt)

    def capture(self, **options):
        cfg = dict(conversationPreview=True, instruction="增加链接",
                   model=dict(protocol="ollama", model="fixture", endpoint="http://localhost:0"))
        cfg.update(options)
        with patch("ai_agent_extensions.call_byok_llm_with_failover",
                   return_value=({"reply": "ok"}, 1, 1, "fixture")) as call:
            out = agent.run_agent(cfg, "")
        self.assertTrue(out["ok"], out)
        self.assertEqual(call.call_count, 1)
        return call.call_args.args[3:5]

    def test_latest_correction_survives_long_history(self):
        history = [{"goal": "只看自营"}]
        history.extend({"goal": "长" * 900, "reply": "答" * 900} for _ in range(18))
        history.append({"goal": "最新要求", "reply": "最终回复"})
        _, prompt = self.capture(chatHistory=history)
        self.assertLess(prompt.index("只看自营"), prompt.index("最新要求"))
        self.assertIn("ASSISTANT: 最终回复", prompt)
        self.assertTrue(prompt.endswith("USER_MESSAGE:\n增加链接"))

    def test_page_keeps_prior_fields_history_and_separate_current_goal(self):
        history = [{"goal": "只看自营 https://example.com/?session=PRIVATE1", "reply": "secret=PRIVATE2"},
                   {"goal": "保留价格"}]
        doc = {"root": {"type": "extract_data", "fields": [
            {"name": "价格", "locator": {"value": ".price"}}]}}
        _, prompt = self.capture(chatHistory=history, instruction="保留价格\n增加链接",
                                 currentGoal="增加链接", existingDsl=doc,
                                 sampleHtml="<article>PRODUCT</article>")
        self.assertIn("只看自营", prompt)
        self.assertIn("GOAL: 增加链接", prompt)
        self.assertEqual(prompt.count("保留价格"), 1)
        self.assertIn(".price", prompt)
        self.assertIn("PRODUCT", prompt)
        self.assertNotIn("PRIVATE", prompt)

    def test_smallest_model_budget_and_latest_instruction_suffix(self):
        goal = "开始" + "文字" * 1500 + "只要最近一页"
        cfg = {"contextWindow": 16384, "modelChain": [{"contextLimit": 2048}],
               "chatHistory": [{"goal": "历史" * 1200}]}
        system = "规则" * 100
        prompt = conversation_prompt(cfg, system, goal, agent.redact_text, agent._estimate_tokens,
                                     page="页面" * 2000, feedback="检查分页",
                                     prior=[{"name": "标题", "selector": ".selector" * 500}])
        self.assertLessEqual(agent._estimate_tokens(system + prompt), 2048 - 512)
        self.assertIn("只要最近一页", prompt)
        self.assertIn("检查分页", prompt)
        self.assertIn("页面", prompt)
        schema = prompt.split("PREVIOUS_FIELDS: ")[1].splitlines()[0]
        self.assertEqual(json.loads(schema), ["标题"])

    def test_unrelated_current_goal_cannot_replace_original_instruction(self):
        _, prompt = self.capture(currentGoal="unexpected", chatHistory=[None, 42, {"goal": {}}])
        self.assertNotIn("unexpected", prompt)
        self.assertTrue(prompt.endswith("增加链接"))


if __name__ == "__main__":
    unittest.main()
