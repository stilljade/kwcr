import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripVTControlCharacters as plain } from 'node:util';
import { selectAction } from '../src/interactive.js';
import { appVersion, canvas, displayWidth, wordmark, type RepoSummary } from '../src/ui.js';
import { browse, previewFrame, summarizeDiff, type Preview } from '../src/report.js';
import { decodeKey, type Frame } from '../src/terminal.js';
import type { FileDiff } from '../src/types.js';

const sizes = [{ columns: 80, rows: 24 }, { columns: 124, rows: 41 }, { columns: 161, rows: 58 }];
const unexpected = () => assert.fail('No prompt, save, or probe expected');
const repo: RepoSummary = { isGit: true, root: '.', name: 'review-kit', branch: 'feat/shortcuts', workingCount: 1, stagedCount: 1,
  bases: [{ name: 'main', mergeBase: 'abc123', ahead: 2 }], branches: [], commits: [{ sha: 'bd319f2', shortSha:'bd319f2', subject:'Add shortcuts' }] };
function check(frame: Frame) {
  const [small] = sizes.map(size => {
    const rows = frame.render(0,false,undefined,size);
    assert(rows.length < size.rows);
    for (const row of rows) assert(displayWidth(plain(row)) < size.columns,row);
    return rows.map(s => s.trim()).filter(Boolean);
  });

  const text = plain(small.join('\n'));
  assert.doesNotMatch(text,/DEMO|需指定仓库|fixture-secret/);
  return text;
}
for (const lang of ['zh','en'] as const) for (const isGit of [true,false]) {
  test(`${lang} ${isGit ? 'Git' : 'outside'} fits responsive home and menus`, async () => {
    await selectAction({ lang, apiKey: 'fixture-secret' },unexpected,unexpected,{
      repo: {...repo,isGit}, color:true, balance:{text:'¥12.34',tone:'ok'},
      async pick(_,__,frame) {
        const text = check(frame);
        for (const key of ['\x1b','\x1b','q','Q']) {
          assert.equal(frame.action!(decodeKey(key),0), key === '\x1b' ? 'draw' : 'exit');
          assert.equal(check(frame),text);
        }
        for (const size of sizes) {
          const lines = frame.render(0,false,undefined,size).map(plain);
          assert.match(lines.at(-1)!,lang === 'en' ? /l 中文/ : /l (English|EN)/);
          if (lang === 'en') assert.doesNotMatch(lines.join('\n').replaceAll('l 中文',''), /\p{Script=Han}/u);
          if (size.columns > 100) {
            if (isGit) assert.match(lines.join('\n'), /Add shortcuts/);
            else {
              const guide = lang === 'en' ? 'Enter Choose repository   s Settings   l 中文' : 'Enter 选择仓库   s 设置   l English';
              const path = lines.findIndex(line => line.trim() === repo.root);
              assert(path >= 0);
              assert.equal(lines[path + 1].trim(), guide);
              for (const line of lines.slice(path, path + 2)) {
                assert(Math.abs(line.indexOf(line.trim()) * 2 + displayWidth(line.trim()) - size.columns) <= 2);
              }
            }
          }
        }
        assert.equal(text.split('\n').filter(line => /^[█╔╗╚╝═║ ]+$/.test(line)).length,6);
        assert(text.includes('v' + appVersion) && text.includes('¥12.34') && text.includes('deepseek-flash'));
        assert.match(text,/Enter.*(开始审查|Start review|选择仓库|Choose repository)/);
        if (isGit) {
          assert.match(text,/main +→ +feat\/shortcuts/);
          frame.action!('tab',0);
          assert.equal(frame.action!(decodeKey('q'),0),'draw');
          assert.match(check(frame),/暂存区|Review staged/);
          frame.action!('cancel',0);
          assert.equal(check(frame),text);
          frame.action!('right',0);
          assert.match(check(frame),/HEAD +→ +(工作区|Working tree)/);
        } else {
          assert.doesNotMatch(text,/基线|branch|工作区|Space|Tab/);
          assert.equal(frame.action!('enter',0),7);
        }
        frame.action!('s',0);
        assert.equal(frame.action!(decodeKey('Q'),0),'draw');
        assert.match(check(frame),/API [Kk]ey[\s\S]+Language/);
        frame.action!('cancel',0);
        for (const size of [{columns:80,rows:23},{columns:60,rows:15},{columns:40,rows:12}]) {
          const rows = frame.render(0,false,undefined,size).map(plain);
          assert(rows.length < size.rows && rows.every(row => displayWidth(row) < size.columns));
          assert.match(rows.at(-1)!,lang === 'en' ? /l 中文/ : size.columns === 40 ? /l EN / : /l (English|EN)/);
          assert.match(rows.join('\n'),/◆ KWCR.*¥12.34[\s\S]*Enter[\s\S]*q/);
        }
        return undefined;
      },
    });
  });
}
test('the startup sweep changes only colors, ends on the static gradient and honors NO_COLOR', t => {
  const old = process.env.NO_COLOR, term = process.env.TERM;
  t.after(() => {
    if (old === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = old;
    if (term === undefined) delete process.env.TERM; else process.env.TERM = term;
  });
  delete process.env.NO_COLOR;
  process.env.TERM = 'xterm-256color';
  const logo = wordmark(true);
  for (const row of logo) assert(new Set(Array.from(row.matchAll(/\x1b\[38;5;(\d+)m/g), m=>m[1])).size >= 4);
  for (let i=0;i<18;i++) assert.deepEqual(wordmark(true,i).map(plain),logo.map(plain));
  assert.notDeepEqual(wordmark(true,3),wordmark(true,12));
  assert.deepEqual(wordmark(true,18),logo);
  process.env.NO_COLOR = '';
  assert.deepEqual(wordmark(true,5),logo.map(plain));
});
test('selection and preview do not start a review, a late preview cannot replace the current scope', async () => {
  const pending: ((result: ReturnType<typeof summarizeDiff>)=>void)[] = [];
  const calls:string[] = [];
  const args = await selectAction({apiKey:'fixture-secret'},unexpected,unexpected,{
    repo, onReview: label=>calls.push(label),
    preview: () => new Promise(resolve=>pending.push(resolve)),
    async pick(_,__,frame) {
      const stop = frame.mount!(()=>{});
      try {
        frame.action!('3',0);
        frame.action!('space',0);
        assert.equal(frame.action!(decodeKey('q'),0),'draw');
        assert.match(check(frame),/正在读取变更/);
        pending[1](summarizeDiff([{path:'active.ts',deleted:false,status:'checked',lines:[{kind:'+',head:2,text:'\x1b[31mfixture-secret visible'}]}]));
        pending[0](summarizeDiff([]));
        await Promise.resolve();
        for (const size of sizes) {
          const text = plain(frame.render(0,false,undefined,size).join('\n'));
          assert.match(text,/active.ts[\s\S]*visible/);
          assert.doesNotMatch(text,/fixture-secret|DEMO/);
          assert(text.includes('─'.repeat(size.columns - 2)));
        }
        frame.action!('enter',0);
        assert.equal(frame.action!(decodeKey('q'),0),'draw');
        assert.match(check(frame),/↑↓ 滚动/);
        frame.action!(decodeKey('\x1b'),0);
        assert.match(check(frame),/Enter 展开/);
        frame.action!(decodeKey('\x1b'),0);
        assert.match(check(frame),/暂存区[\s\S]*1 个文件.*\+1/);
        assert.deepEqual(calls,[]);
        const choice=frame.action!('enter',0);
        assert.equal(typeof choice,'number');
        return choice as number;
      } finally { stop(); }
    },
  });
  assert.deepEqual(args,['check','--staged']);
  assert.deepEqual(calls,['审查暂存区改动']);
});

const readers = [...sizes,{columns:170,rows:55}];
const sample = (path: string, text: string): FileDiff => ({ path, deleted:false, status:'checked', lines:[{head:110,kind:'+',text}] });
function screen(view: Preview, size: typeof sizes[number], lang: 'zh'|'en' = 'zh') {
  const c = canvas(size.columns, size.rows, true, 'reader');
  const raw = previewFrame(view,'private-fixture-value',lang,c,size.rows);
  const rows = raw.map(plain);
  assert(rows.length < size.rows);
  assert(rows.every(row => displayWidth(row) < size.columns));
  assert(rows.includes(' ' + '─'.repeat(size.columns-2)));
  assert.doesNotMatch(raw.join('\n'),/private-fixture-value|\x1b\[31m|\x07/);
  return rows;
}
test('file browser exposes basenames first, distinguishes duplicate names and shows the entire selected path', () => {
  const prefix = 'app/src/main/java/example/library/bean/invite/';
  const names = ['InviteInfoBean.kt','InviteRecordListBean.kt','ShareUrlBean.kt'];
  const files = names.map(n => sample(prefix + n,'content'));
  for (const module of ['alpha','bravo']) files.push(sample('modules/'+module+'/src/main/java/example/shared/MySharedViewModel.kt','content'));
  for (const size of readers) {
    const view = summarizeDiff(files);
    for (const name of names) {
      const rows=screen(view,size);
      for (const other of names) assert(rows.some(row=>row.trimStart().replace(/^▌ /,'').startsWith(other)));
      assert(rows.some(row=>row.includes(prefix+name)));
      const both = rows.filter(row=>row.includes('MySharedViewModel.kt'));
      assert.match(both[0],/alpha/);
      assert.match(both[1],/bravo/);
      browse(view,'down',1);
    }
  }
});
test('expanded preview renders every code character, CJK and tabs, including continuations beyond the first screen', () => {
  const value = '    '+('开发 🐾 e\u0301 var  longText = ' + 'r'.repeat(80)).repeat(14) + ' READ_TO_THE_END';
  for (const size of readers) {
    const view = summarizeDiff([sample('app/config.gradle','\t'+value.slice(4))]);
    browse(view,'enter',0);
    const seen = new Map<number,string>();
    for (;;) {
      const rows = screen(view,size);
      const top = view.offset!, page = view.page!, total = view.layout!.rows.length;
      const start = rows.findIndex(row=>row.includes('变更片段')) + 1;
      for (let j=0;j<Math.min(page,total-top);j++) seen.set(top+j, rows[start+j].slice(10));
      if (top + page >= total) break;
      browse(view,'pageDown',0);
      assert(view.offset! > top);
    }
    assert.equal([...seen.values()].join(''), value);
    browse(view,'home',0);
    assert.equal(view.offset,0);
    assert.match(screen(view,size).join('\n'),/110  \+     开发/);
  }
});
test('large windows use the available rows, preserve selection through resize and page in both modes', () => {
  const files = Array.from({length:280},(_,i)=>sample('folder/item-'+i+'.ts','file'));
  files[1].lines = Array.from({length:190},(_,i)=>({kind:i%2?'-':'+',base:100+i,head:100+i,text:'    entry_'+i+' '+('a'.repeat(96))+' right_edge'}));
  const view = summarizeDiff(files);
  assert.equal(decodeKey('\x1b[6~'),'pageDown');
  assert.equal(decodeKey('\x1b[5~'),'pageUp');
  assert.equal(decodeKey('\x1b[H'),'home');
  assert.equal(decodeKey('\x1b[F'),'end');
  screen(view,readers[0]);
  browse(view,'end',0);
  assert.match(screen(view,readers[0]).join('\n'),/280 \/ 280/);
  browse(view,'home',0);
  browse(view,'down',1);
  browse(view,'enter',0);
  const large=screen(view,readers[2]);
  assert(large.filter(line=>line.includes('right_edge')).length>=45);
  assert(!large.some(line=>line.includes('…')));
  browse(view,'pageDown',0);
  const first=screen(view,readers[2]).find(line=>line.includes('entry_'))!.match(/entry_\d+/)![0];
  for (const size of [readers[0],readers[1],readers[2]]) {
    const rows=screen(view,size);
    assert(rows.some(row=>row.includes(first)));
    assert(rows[0].includes('2 / 280'));
  }
  browse(view,'end',0);
  assert(screen(view,readers[2]).some(row=>row.includes('entry_189')));
  browse(view,'pageUp',0);
  assert(!screen(view,readers[2]).some(row=>row.includes('entry_189')));
});
test('full paths and code are sanitized before wrapping and skipped files remain unavailable', () => {
  const file=sample('src/'+'文件名'.repeat(20)+'/config.ts','    before    \x1b[31mprivate-fixture-value\x07 after');
  for (const size of readers) {
    const view=summarizeDiff([file]);
    browse(view,'enter',0);
    const rows=screen(view,size,'en');
    const path=rows.slice(2,rows.findIndex(row=>row.includes('Changes'))).map(s=>s.trimEnd().slice(1)).join('');
    assert(path.startsWith(file.path));
    assert.match(rows.join('\n'),/before    \[REDACTED_SECRET:/);
    const skipped = summarizeDiff([{...file,status:'skipped_sensitive'}]);
    assert.doesNotMatch(screen(skipped,size).join('\n'),/before|after/);
  }
});

test('long filenames wrap in the list; changing files never leaves a stale code pane', () => {
  const names = ['VeryLong'.repeat(20)+'FirstAdapter.kt','VeryLong'.repeat(20)+'SecondAdapter.kt'];
  const view = summarizeDiff(names.map((name,i) => sample('src/'+name,'chosen_'+i)));
  for (const name of names) {
    const text = screen(view,readers[0]).join('\n');
    assert(!text.includes('…'));
    assert.match(text,/FirstAdapter\.kt/);
    assert.match(text,/SecondAdapter\.kt/);
    assert(text.includes('chosen_'+names.indexOf(name)));
    browse(view,'down',1);
  }
});
test('a path taller than the window and the diff after it remain reachable', () => {
  const view=summarizeDiff([sample('source/'+'subfolder/'.repeat(190)+'UniqueTail.kt','    code_after_path')]);
  browse(view,'enter',0);
  const first=screen(view,readers[0]);
  assert(first.some(s=>s.includes('source/')));
  browse(view,'end',0);
  const bottom=screen(view,readers[0]).join('\n');
  assert(bottom.includes('UniqueTail.kt'));
  assert(bottom.includes('code_after_path'));
  assert(!bottom.includes('…'));
});

test('wide scopes use the latest SHA and omit unavailable comparisons', async () => {
  for (const populated of [false,true]) {
    const current = { ...repo, bases: [], totalCount: 4, stagedCount: 0,
      commits: populated ? Array(3).fill(repo.commits[0]) : [],
      branches: populated ? [{name:'dev',ref:'refs/heads/dev',subject:'work'}] : [] };
    await selectAction({lang:'en',apiKey:'fixture-secret'},unexpected,unexpected,{
      repo:current, async pick(_,__,frame) {
        for (const size of sizes.slice(1)) {
          const strip = frame.render(0,false,undefined,size).find(line=>line.includes('○ Branch'));
          assert.equal(strip?.trim(), '○ Branch   ● Working tree 4   ○ Staged 0   ○ Latest commit' +
            (populated ? ' bd319f2   ○ Compare 1' : '   ○ Compare'));
        }
        return undefined;
      },
    });
  }
});

test('wide diffstat scales to the peak and preserves both colors for mixed changes', async () => {
  const files = [[100,0],[1,49],[19,1],[0,1]].map(([plus,minus],i) => {
    const file = sample('file-'+i+'.ts','');
    file.lines = Array.from({length:plus+minus},(_,j)=>({kind:j<plus?'+':'-',head:j+1,base:j+1,text:'line'}));
    return file;
  });
  await selectAction({apiKey:'fixture-secret'},unexpected,unexpected,{
    repo, color:true, async preview() { return summarizeDiff(files); },
    async pick(_,__,frame) {
      const stop = frame.mount!(()=>{});
      try {
        await Promise.resolve();
        for (const size of sizes.slice(1)) {
          const bars = frame.render(0,false,undefined,size).filter(line=>line.includes('▓'));
          assert.deepEqual(bars.map(line=>plain(line).match(/▓+/)![0].length),[10,5,2,1]);
          const {p} = canvas(size.columns,size.rows,true);
          assert(bars[1].endsWith(p.ok('▓') + p.err('▓▓▓▓')));
          assert(bars[2].endsWith(p.ok('▓') + p.err('▓')));
        }
      } finally { stop(); }
      return undefined;
    },
  });
});

test('fluid panels grow, prioritize checked files and preserve preview across live language changes', async () => {
  assert.deepEqual([40,60,80,94,124,161,200].map(cols => canvas(cols,24,false).w),[38,58,72,82,109,141,144]);
  const files = Array.from({length:24},(_,i)=>sample('item-'+i+'.ts','content-'+i));
  files[0].status = 'skipped_binary';
  files[2].path = '目录/'.repeat(70) + 'tail.ts';
  files[2].lines.push({kind:'-',base:1,text:'deleted'});
  files[3].path = 'fixture-secret/test.ts';
  const saves: unknown[] = [];
  let calls = 0;
  await selectAction({apiKey:'fixture-secret'},unexpected,values=>saves.push(values),{
    repo:{...repo,root:'/fixture-secret/project'},color:true,
    async preview() { calls++; return summarizeDiff(files); },
    async pick(_,__,frame) {
      const stop = frame.mount!(()=>{});
      const render = (size = sizes[2]) => {
        const rows = frame.render(0,false,undefined,size).map(plain);
        assert(rows.length < size.rows && rows.every(line=>displayWidth(line)<size.columns));
        const text = rows.join('\n');
        assert.doesNotMatch(text,/fixture-secret|…|PgUp\/PgDn  [0-9]/);
        return text;
      };
      const key = (input: string) => assert.equal(frame.action!(decodeKey(input),0),'draw');
      try {
        await Promise.resolve();
        const [small,large,huge] = sizes.map(render);
        assert.doesNotMatch(small,/变更文件预览|○/);
        for (const text of [large,huge]) {
          assert.match(text,/● 当前分支 2.*○ 工作区 1.*○ 暂存区 1.*○ 最近提交 bd319f2 +○ 自选对比 *$/m);
          assert.match(text,/变更文件预览 · 已纳入 23 · 跳过 1.*Space 展开完整差异\n +● \.\..*tail.ts +\+1 −1 +▓▓\n +● item-1.ts/);
          assert.match(text,/其余 \d+ 个变更文件/);
        }
        const count = (text: string) => text.match(/item-\d+\.ts/g)!.length;
        assert(count(huge)>count(large));
        key('l');
        assert.match(render(),/Changed files · 23 checked · 1 skipped/);
        key(' ');
        assert.match(render(),/Binary skipped/);
        key('\x1b[B');
        assert.match(render(),/content-1/);
        key('L');
        assert.match(render(),/变更预览.*2 \/ 24[\s\S]*content-1/);
        key(' ');
        key('\t');
        key('L');
        assert.match(render(),/Review scope/);
        key('s');
        key('l');
        assert.match(render(),/设置[\s\S]*review-kit · .*project/);
        assert.equal(calls,1);
        assert.deepEqual(saves,['en','zh','en','zh'].map(KWCR_LANG=>({KWCR_LANG})));
      } finally { stop(); }
      return undefined;
    },
  });
});
