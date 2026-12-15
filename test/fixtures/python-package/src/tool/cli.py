"""Command line entry point for the tool."""
from tool.m01 import step_01
from tool.m02 import step_02
from tool.m03 import step_03
from tool.m04 import step_04
from tool.m05 import step_05
from tool.m06 import step_06
from tool.m07 import step_07
from tool.m08 import step_08
from tool.m09 import step_09
from tool.m10 import step_10
from tool.m11 import step_11
from tool.m12 import step_12
from tool.m13 import step_13
from tool.store.db import save


def main():
    """Run every step and save the result."""
    total = 0
    total += step_01(total)
    total += step_02(total)
    total += step_03(total)
    total += step_04(total)
    total += step_05(total)
    total += step_06(total)
    total += step_07(total)
    total += step_08(total)
    total += step_09(total)
    total += step_10(total)
    total += step_11(total)
    total += step_12(total)
    total += step_13(total)
    save(total)
    return total
