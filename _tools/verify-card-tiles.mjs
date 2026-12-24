import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';

// 加载真实的展示逻辑和库同步逻辑。只替换设备文件访问，统计读盘和绑定读取次数。
const read = path => readFileSync(new URL('../entry/src/main/ets/' + path + '.ets', import.meta.url), 'utf8');
const js = ['theme/AppTheme', 'services/Live2DLibrary', 'services/CardTilePresenter']
  .map(path => stripTypeScriptTypes(read(path).replace(/^import .*$/gm, '').replace(/^export /gm, '')))
  .join('\n');
const [lib, tiles, colors] = new Function(js + '\nreturn [Live2DLibrary,CardTilePresenter,AppColors]')();
const make = (id, fields = {}) => ({
  id, name: id, subtitle: '', fromRoot: false, ok: true, detail: '', live2d: '',
  animMotion: '', vitsDir: 'voice', linesFile: 'lines', personaText: '',
  isPmx: () => false, hasLive2dHint: () => false, ...fields
});
const input = [
  make('active'), make('pending'), make('missing', {hasLive2dHint: () => true}),
  make('embedded', {live2d:'in-card'}), make('pmx', {isPmx: () => true}),
  make('bad', {ok:false, detail:'invalid'}), make('quiet', {live2d:'embedded', vitsDir:''})
];
const cards = new Map(input.map(c => [c.id, c]));
const user = {modelId: 'm', source: 'user', confirmed: true};
const bindings = new Map([['active', user], ['pending', {...user, source:'auto', confirmed:false}]]);
let reads = 0, scans = 0;
const mgr = {
  getRootUri: () => 'library',
  mergeAvatarBindings(valid) {
    assert.deepEqual([...valid.keys()], ['active']);
    return valid.size;
  },
  listAll() { scans++; return input; },
  isAvatarDismissed: () => true,
  getAvatarBinding(id) { reads++; return bindings.get(id) ?? null; }
};
lib.resolveRootRef = () => 'library';
lib.scanModels = () => [{modelId:'m', name:'First'}, {modelId:'m', name:'Second'}, {modelId:'n',name:''}];
lib.writeModelsManifest = () => true;
lib.readBindings = () => new Map([['active', user], ['orphan', {modelId:'gone'}]]);
const sync = lib.sync('files', mgr, input);
assert.equal(scans, 0);
assert.equal(sync.modelNames.get('m'), 'First');
assert.equal(sync.modelNames.get('n'), 'n');
lib.sync('files', mgr);
assert.equal(scans, 1);
const render = (active = 'active') => tiles.rows(cards, active, sync.modelNames, mgr);
const rows = render();
assert.equal(reads, 4);
assert.equal(rows.length, input.length);
assert.equal(rows[0].appearance, '外观：First');
assert.equal(rows[0].active, true);
assert.match(rows[1].appearance, /待确认/);
assert.match(rows[2].appearance, /未绑定外观/);
assert.equal(rows[2].appearanceColor, colors.warn);
assert.match(rows[3].appearance, /Live2D/);
assert.match(rows[4].appearance, /3D/);
assert.equal(rows[5].capability, 'invalid');
assert.equal(rows[6].capabilityColor, colors.warn);
const changed = next => next.filter((r, i) => r.key !== rows[i].key).map(r => r.id);
assert.deepEqual(changed(render()), []);
assert.deepEqual(changed(render('pmx')), ['active','pmx']);
bindings.delete('active');
assert.deepEqual(changed(render()), ['active']);
bindings.set('active', user);
cards.set('pending', make('pending', {name:'New name'}));
assert.deepEqual(changed(render()), ['pending']);
assert.deepEqual(tiles.rows(new Map(), '', new Map(), mgr), []);
const many = new Map(Array.from({length:1000}, (_,i) => [String(i), make(String(i))]));
reads = 0;
tiles.rows(many, '', sync.modelNames, mgr);
assert.equal(reads, many.size);
console.log('PASS card tiles: 1000 rows / 1000 binding reads, snapshot / fallback, keys, labels and colors');
