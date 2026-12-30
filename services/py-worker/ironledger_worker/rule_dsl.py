import ast
import operator
import datetime
from decimal import Decimal
from typing import Any

# Allowed operators
ALLOWED_OPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
    ast.Eq: operator.eq,
    ast.NotEq: operator.ne,
    ast.Lt: operator.lt,
    ast.LtE: operator.le,
    ast.Gt: operator.gt,
    ast.GtE: operator.ge,
    ast.And: lambda a, b: a and b,
    ast.Or: lambda a, b: a or b,
    ast.Not: operator.not_,
    ast.USub: operator.neg,
}

# Whitelisted context fields
ALLOWED_FIELDS = {"amount", "date", "description", "account_code", "reference", "currency"}

class RuleEvaluator(ast.NodeVisitor):
    def __init__(self, context: dict[str, Any]):
        self.context = context
        self.result = None
        self.node_count = 0
        self.max_node_count = 100

    def visit(self, node):
        self.node_count += 1
        if self.node_count > self.max_node_count:
            raise ValueError("Rule too complex")
        
        method_name = f"visit_{type(node).__name__}"
        visitor = getattr(self, method_name, None)
        if not visitor and not isinstance(node, (ast.Expression, ast.Load)):
             raise ValueError(f"Unsupported node type: {type(node).__name__}")
        
        super().visit(node)

    def visit_BoolOp(self, node):
        values = [self.eval_node(n) for n in node.values]
        op = ALLOWED_OPS[type(node.op)]
        res = values[0]
        for v in values[1:]:
            res = op(res, v)
        self.result = res

    def visit_BinOp(self, node):
        left = self.eval_node(node.left)
        right = self.eval_node(node.right)
        op = ALLOWED_OPS[type(node.op)]
        if isinstance(node.op, ast.Mult) and (
            isinstance(left, (str, bytes, list, tuple))
            or isinstance(right, (str, bytes, list, tuple))
        ):
            raise ValueError("Sequence multiplication not allowed")
        if (
            isinstance(node.op, ast.Add)
            and isinstance(left, (str, bytes))
            and isinstance(right, (str, bytes))
            and len(left) + len(right) > 4096
        ):
            raise ValueError("String result too large")
        self.result = op(left, right)

    def visit_Compare(self, node):
        left = self.eval_node(node.left)
        for op_node, comparator_node in zip(node.ops, node.comparators):
            right = self.eval_node(comparator_node)
            op = ALLOWED_OPS[type(op_node)]
            if not op(left, right):
                self.result = False
                return
            left = right
        self.result = True

    def visit_UnaryOp(self, node):
        op = ALLOWED_OPS[type(node.op)]
        self.result = op(self.eval_node(node.operand))

    def visit_Constant(self, node):
        self.result = node.value

    def visit_Name(self, node):
        if node.id not in ALLOWED_FIELDS:
            raise ValueError(f"Unknown field: {node.id}")
        self.result = self.context.get(node.id)

    def eval_node(self, node):
        self.visit(node)
        return self.result

def evaluate_rule(rule_str: str, context: dict[str, Any]) -> bool:
    if not isinstance(rule_str, str) or len(rule_str) > 4096:
        raise ValueError("Invalid rule")
    try:
        tree = ast.parse(rule_str, mode="eval")
        evaluator = RuleEvaluator(context)
        return bool(evaluator.eval_node(tree.body))
    except (ValueError, TypeError, SyntaxError, KeyError, ZeroDivisionError, OverflowError, RecursionError):
        raise ValueError("Invalid rule")
