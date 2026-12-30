import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// 在隔离的测试加载器中导出内层组件。只用虚构的编号和接口数据。
test('检索与关联面板只发送编号与选定类型，核对依据后换记忆清除旧结果', async()=>{
	const client = readFileSync(new URL('../lib/client.soul.js',import.meta.url),'utf8');
	const h = (type,props,...kids)=>({type,props:props ?? {},kids:kids.flat(Infinity)});
	const hooks=[], posts=[], notices=[];
	let index, effect, panel, nodes;
	const react = {
		Fragment:Symbol(),
		useState(initial) {
			const i = index++;
			if (!(i in hooks)) hooks[i] = initial;
			return [hooks[i],v=>{ hooks[i]=typeof v==='function' ? v(hooks[i]) : v; }];
		},
		useEffect:fn=>{effect=fn;}
	};
	const window = { __ModuleLoader__:{load({factory}) { panel=factory(()=>react).HipControls; }} };
	runInNewContext(client.replace('return { InspectorPane, ActivityPane };','return { HipControls };'),{window});
	const ui = {h, Group:(p,...kids)=>h('section',p,...kids), Muted:s=>s, Input:p=>h('input',p),
		Select:(p,...kids)=>h('select',p,...kids),Button:(p,...kids)=>h('button',p,...kids)};
	const ownerId='user:master';
	const memories=[1,2,3].map(id=>({id,ownerId,channelId:id===3?'group:other':'private:demo',content:'虚构原文'+id}));
	async function api(method,path,body) {
		assert.equal(path,'/hippocampus');
		if (method==='GET') return {ok:true,mode:'enhanced'};
		posts.push(structuredClone(body));
		return body.action==='inspect' ? {ok:true,basis:'words',weak:true} : {ok:true,changed:true};
	}
	function draw() {
		index=0; nodes=[];
		function visit(n) {
			if (n==null || typeof n==='boolean') return;
			nodes.push(n);
			if (n.kids) n.kids.forEach(visit);
		}
		visit(panel({ownerId,ui,api,notify:msg=>notices.push(msg),memories,persons:[{ownerId}]}));
	}
	const control = name=>nodes.find(n=>n.props?.['aria-label']===name).props;
	const button = name=>nodes.find(n=>n.type==='button' && n.kids.includes(name)).props;
	const change=(key,value)=>{control(key).onChange({target:{value}});draw();};
	draw(); effect(); await new Promise(r=>setImmediate(r)); draw();
	assert.ok(button('确认关联').disabled);
	change('记忆编号 A','1'); change('记忆编号 B','2');
	await button('核对依据').onClick(); draw();
	assert.ok(nodes.includes('弱联想，仅供参考 · 正文词语相近'));
	change('关系类型','goal');
	await button('确认关联').onClick(); draw();
	await button('解除关联').onClick(); draw();
	const pair = {ownerId,fromId:1,toId:2};
	assert.deepEqual(posts,[{action:'inspect',...pair},{action:'link',...pair,relation:'goal'},{action:'unlink',...pair}]);
	assert.match(notices.at(-1),/不再自动联想/);
	await button('核对依据').onClick(); draw();
	change('记忆编号 B','3');
	assert.equal(control('关系类型').value,'related');
	assert.ok(button('核对依据').disabled);
	assert.ok(!nodes.includes('弱联想，仅供参考 · 正文词语相近'));
});
