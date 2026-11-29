const MODIFIERS = new Map([
  ['⌃',59], ['ctrl',59], ['control',59],
  ['⇧',56], ['shift',56],
  ['⌥',58], ['alt',58], ['option',58],
  ['⌘',55], ['cmd',55], ['command',55], ['meta',55],
  ['fn',63], ['function',63],
  ['rightcommand',54], ['rightcmd',54], ['rightmeta',54],
  ['rightshift',60], ['rightoption',61], ['rightalt',61],
  ['rightcontrol',62], ['rightctrl',62],
]);
const KEYS = new Map(Object.entries({
  a:0,s:1,d:2,f:3,h:4,g:5,z:6,x:7,c:8,v:9,b:11,q:12,w:13,e:14,r:15,y:16,t:17,
  '1':18,'2':19,'3':20,'4':21,'6':22,'5':23,'9':25,'7':26,'8':28,'0':29,
  o:31,u:32,i:34,p:35,l:37,j:38,k:40,n:45,m:46,
  return:36,enter:36,esc:53,escape:53,backspace:51,delete:51,tab:48,space:49,
  left:123,right:124,down:125,up:126,
}));

export function parseHotkey(value) {
  if (typeof value !== 'string' || !value.trim()) return [];
  const tokens = value.replace(/([⌃⇧⌥⌘])/g, ' $1 ').split(/[+\s]+/).filter(Boolean);
  const mods = [], keys = [];
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (MODIFIERS.has(lower)) {
      const code = MODIFIERS.get(lower); if (!mods.includes(code)) mods.push(code);
    } else if (KEYS.has(lower)) keys.push(KEYS.get(lower));
    else throw new Error(`Неподдерживаемая клавиша: ${token}`);
  }
  if (keys.length > 1 || (!keys.length && mods.length !== 1)) throw new Error('Нужно указать одну основную клавишу.');
  return [...mods, ...keys];
}

// Letter shortcuts should keep their Latin character independently of the
// active keyboard layout. Option-modified shortcuts are layout-dependent.
export function shortcutCharacter(codes) {
  if (!Array.isArray(codes) || !codes.length || codes.includes(58) || codes.includes(61)) return undefined;
  const code = codes[codes.length - 1];
  const entry = [...KEYS].find(([name, value]) => /^[a-z]$/.test(name) && value === code);
  if (!entry) return undefined;
  return codes.includes(56) || codes.includes(60) ? entry[0].toUpperCase() : entry[0];
}
