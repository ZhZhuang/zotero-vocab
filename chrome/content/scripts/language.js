/* Window-only online providers. No Store writes or persistent result cache. */
var VocabLanguage = (() => {
 const names = {bing:'必应', haici:'海词', youdao:'有道', google:'谷歌'};
 async function dictionary(provider, word, request, parse) {
  if (provider === 'google') return ['us','uk'].map(accent => ({accent, text:'', audio:'https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl='+ (accent==='us'?'en-US':'en-GB') +'&q='+encodeURIComponent(word)}));
  if (provider === 'youdao') {
   const json = await request('https://dict.youdao.com/jsonapi?q='+encodeURIComponent(word));
   const item = json.ec?.word?.[0];
   if (!item) throw Error('有道未收录该词');
   return ['us','uk'].map(accent => ({accent, text:item[accent+'phone'] || '',audio:'https://dict.youdao.com/dictvoice?audio='+encodeURIComponent(word)+'&type='+(accent==='us'?2:1)}));
  }
  const url = provider === 'bing' ? 'https://cn.bing.com/dict/search?q='+encodeURIComponent(word) : 'https://dict.cn/'+encodeURIComponent(word);
  const html = parse(await request(url, {}, 'text'));
  if (provider === 'bing') return ['us','uk'].map(accent => {
   const path = html.querySelector('#bigaud_'+accent)?.getAttribute('data-mp3link');
   return {accent, text:html.querySelector(accent==='us'?'.hd_prUS':'.hd_pr')?.textContent?.trim() || '',audio:path ? new URL(path,url).href : ''};
  });
  return Array.from(html.querySelectorAll('.phonetic > span')).map(node => {
   const path = node.querySelector('[naudio]')?.getAttribute('naudio');
   return {accent:node.textContent.trim().startsWith('英')?'uk':'us',text:node.querySelector('bdo')?.textContent || '',audio:path ? new URL(path,'https://audio.dict.cn/').href : ''};
  });
 }
 async function translate(provider, text, request, parse) {
  // All pieces use the same provider; never truncate the original.
  const pieces = text.match(/[\s\S]{1,900}(?:\s|$)|[\s\S]{1,900}/gu) || [];
  const output=[];
  for (const piece of pieces) {
   if (provider==='google') {
    const json=await request('https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q='+encodeURIComponent(piece));
    const value=json?.[0]?.map(row=>row[0] || '').join('');
    if (!value) throw Error('谷歌未返回译文');
    output.push(value);
   } else {
    const page=await request('https://www.bing.com/translator',{},'text');
    const tokenMatch=page.match(/params_AbusePreventionHelper\s*=\s*(\[[^;]+\])/);
    const ig=page.match(/IG:\s*"([^"]+)"/)?.[1];
    const iid=parse(page).querySelector('#rich_tta')?.getAttribute('data-iid');
    if (!tokenMatch || !ig || !iid) throw Error('必应接口暂不可用');
    const [key,token]=JSON.parse(tokenMatch[1]);
    const body=new URLSearchParams({fromLang:'en',to:'zh-Hans',text:piece,key:String(key),token});
    const json=await request('https://www.bing.com/ttranslatev3?isVertical=1&IG='+encodeURIComponent(ig)+'&IID='+encodeURIComponent(iid),{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:body.toString()});
    const value=json?.[0]?.translations?.[0]?.text;
    if (!value) throw Error('必应未返回译文');
    output.push(value);
   }
  }
  return output.join('');
 }
 return {names,dictionary,translate};
})();
