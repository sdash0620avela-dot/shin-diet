import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const E=globalThis.WorkoutEngine=require('../workout-engine.js');
require('../exercise-search.js');
const db=globalThis.ExerciseSearch;
test('offline discovery has 1000+ names and isolates unverified gym equipment',()=>{
 assert.ok(db.all().length>=1000);
 assert.equal(new Set(db.all().map(e=>e.name)).size,db.all().length);
 assert.ok(db.all().every(e=>Object.hasOwn(db.parts,e.part)&&Object.hasOwn(E.EQUIP,e.equip)));
 assert.ok(!E.CATALOG.some(e=>e.source));
});
test('aliases and manufacturer',()=>{
 const press=E.exactEntry('ダンベルショルダープレス');
 for(const q of ['DBショルダープレス','だんべるしょるだーぷれす','Dumbbell Shoulder Press'])assert.ok(db.matches(press,q));
 for(const q of ['ハンマーストレングス','テクノジム'])assert.ok(db.all().some(e=>db.maker(e.name)&&db.matches(e,q)));
});
test('monthly fetch can fail without erasing local results',async t=>{
 const count=db.all().length;t.mock.method(globalThis,'fetch',async()=>{throw Error('offline')});
 assert.equal(await db.refresh(),false);assert.equal(db.all().length,count);
});
test('worker only accepts URLs returned by search',async t=>{
 const worker=(await import('../api/analyze-meal.js')).default;
 const url='https://example.org/exercise';
 const sample={name:'テスト',english:'test',part:'arms',equip:'machine',guide:'動作確認',url};
 t.mock.method(globalThis,'fetch',async u=>u.includes('auth/v1')?Response.json({id:'tester'}):Response.json({output:[{type:'web_search_call',action:{sources:[{url}]}},{content:[{type:'output_text',text:JSON.stringify({items:[sample,{...sample,url:'https://example.org/unverified'}]})}]}]}));
 const req=new Request('https://example.org/',{method:'POST',headers:{Origin:'http://localhost:8000',Authorization:'Bearer test'},body:JSON.stringify({kind:'exercise_lookup',query:'test'})});
 const result=await worker.fetch(req,{SUPABASE_URL:'https://example.org',SUPABASE_PUBLISHABLE_KEY:'test',OPENAI_API_KEY:'test',AI_CHAT_RATE_LIMITER:{limit:async()=>({success:true})}});
 assert.deepEqual((await result.json()).items,[sample]);
});
