// 算式解析（递归下降；只接受数字 + - * / ( ) . %，不使用 eval）
// ============================================================================

class CalcParser {
  private s: string = '';
  private i: number = 0;
  private bad: boolean = false;

  constructor(s: string) {
    this.s = s;
  }

  parse(): number {
    this.i = 0;
    this.bad = false;
    const v: number = this.expr();
    this.skipSpace();
    if (this.bad || this.i !== this.s.length || !Number.isFinite(v)) {
      this.bad = true;
      return NaN;
    }
    return v;
  }

  private skipSpace(): void {
    while (this.i < this.s.length && this.s.charAt(this.i) === ' ') {
      this.i++;
    }
  }

  private peek(): string {
    return this.i < this.s.length ? this.s.charAt(this.i) : '';
  }

  private expr(): number {
    let v: number = this.term();
    while (!this.bad) {
      this.skipSpace();
      const c: string = this.peek();
      if (c === '+') {
        this.i++;
        v += this.term();
      } else if (c === '-') {
        this.i++;
        v -= this.term();
      } else {
        break;
      }
    }
    return v;
  }

  private term(): number {
    let v: number = this.factor();
    while (!this.bad) {
      this.skipSpace();
      const c: string = this.peek();
      if (c === '*') {
        this.i++;
        v *= this.factor();
      } else if (c === '/') {
        this.i++;
        const d: number = this.factor();
        if (this.bad || d === 0) {
          this.bad = true;
          return 0;
        }
        v /= d;
      } else {
        break;
      }
    }
    return v;
  }

  private factor(): number {
    this.skipSpace();
    const c: string = this.peek();
    if (c === '+') {
      this.i++;
      return this.factor();
    }
    if (c === '-') {
      this.i++;
      return -this.factor();
    }
    if (c === '(') {
      this.i++;
      const v: number = this.expr();
      this.skipSpace();
      if (this.peek() !== ')') {
        this.bad = true;
        return 0;
      }
      this.i++;
      return this.percentTail(v);
    }
    const start: number = this.i;
    let dots: number = 0;
    while (this.i < this.s.length) {
      const ch: string = this.s.charAt(this.i);
      if (ch >= '0' && ch <= '9') {
        this.i++;
      } else if (ch === '.') {
        dots++;
        if (dots > 1) {
          this.bad = true;
          return 0;
        }
        this.i++;
      } else {
        break;
      }
    }
    if (this.i === start) {
      this.bad = true;
      return 0;
    }
    const num: number = Number(this.s.substring(start, this.i));
    if (!Number.isFinite(num)) {
      this.bad = true;
      return 0;
    }
    return this.percentTail(num);
  }

  private percentTail(v: number): number {
    this.skipSpace();
    if (this.peek() === '%') {
      this.i++;
      return v / 100;
    }
    return v;
  }
}

export function evalExpression(expr: string): number {
  const p: CalcParser = new CalcParser(expr);
  const v: number = p.parse();
  return Number.isFinite(v) ? v : NaN;
}

