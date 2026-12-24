// 每行依次为货币代码、显示名称、匹配别名。单字“元”易误判，不作为别名。
const CURRENCIES: string[][] = [
  ['CNY', '人民币', '人民幣', 'RMB'],
  ['USD', '美元', '美金'],
  ['JPY', '日元', '日币', '日幣', '円'],
  ['EUR', '欧元', '歐元'],
  ['GBP', '英镑', '英鎊'],
  ['HKD', '港币', '港元', '港幣'],
  ['KRW', '韩元', '韓元', '韩币', '韓幣'],
  ['TWD', '新台币', '新臺幣', '台币', '台幣'],
  ['AUD', '澳元', '澳大利亚元'],
  ['CAD', '加元', '加拿大元'],
  ['SGD', '新加坡元', '新币'],
  ['CHF', '瑞士法郎'],
  ['THB', '泰铢', '泰銖'],
  ['RUB', '卢布', '盧布'],
  ['INR', '印度卢比'],
  ['MYR', '林吉特'],
  ['VND', '越南盾'],
  ['IDR', '印尼盾'],
  ['PHP', '菲律宾比索'],
  ['NZD', '新西兰元'],
  ['SEK', '瑞典克朗'],
  ['NOK', '挪威克朗'],
  ['DKK', '丹麦克朗'],
  ['PLN', '波兰兹罗提'],
  ['TRY', '土耳其里拉'],
  ['ZAR', '南非兰特'],
  ['MXN', '墨西哥比索'],
  ['BRL', '巴西雷亚尔'],
  ['SAR', '沙特里亚尔'],
  ['AED', '阿联酋迪拉姆']
];

export class CurrencyCatalog {
  private codes: Map<string, string> = new Map<string, string>();
  private labels: Map<string, string> = new Map<string, string>();
  readonly pattern: string;

  constructor() {
    const aliases: string[] = [];
    for (const row of CURRENCIES) {
      this.labels.set(row[0], row[1]);
      this.codes.set(row[0], row[0]);
      aliases.push(row[0]);
      for (let i = 1; i < row.length; i++) {
        this.codes.set(row[i], row[0]);
        aliases.push(row[i]);
      }
    }
    aliases.sort((a: string, b: string): number => b.length - a.length);
    this.pattern = aliases.join('|');
  }

  code(token: string): string {
    const key: string = token.toUpperCase();
    return this.codes.get(key) ?? key;
  }

  label(code: string): string {
    return this.labels.get(code) ?? code;
  }
}
