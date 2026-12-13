import { describe, it, expect } from 'vitest';
import { evaluate } from '../evaluator';
import { parseCommand } from '../parser';
import { DEFAULT_CONFIG } from '../defaults';

function eval_(cmd: string) {
  return evaluate(parseCommand(cmd), DEFAULT_CONFIG);
}

describe('defaults: exec-flag gating on always-allowed tools (PRD 00090)', () => {
  describe('rm: zero-static-arg hole (xargs rm / find -exec rm {} ;)', () => {
    it('asks on xargs rm (rm resolves to zero static args)', () => {
      expect(eval_('xargs rm').decision).toBe('ask');
    });

    it('asks on find . -exec rm {} ;', () => {
      expect(eval_('find . -exec rm {} ;').decision).toBe('ask');
    });

    it('control: xargs -n1 echo still allows', () => {
      expect(eval_('xargs -n1 echo').decision).toBe('allow');
    });

    it('control: rm a b c (3 static operands) still allows', () => {
      expect(eval_('rm a b c').decision).toBe('allow');
    });
  });
});
