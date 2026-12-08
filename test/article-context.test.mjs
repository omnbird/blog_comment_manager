/** 文章与评论输入隔离及旧摘要失效，不模拟 DOM。 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {articleFields,requireArticleContext} from '../extension/lib/article-context.js';

test('没有明确原文来源时拒绝摘要、正文准备，旧摘要及评论必须失效',()=>{
  const previous={summary:'评论区摘要',comment:'评价广告的旧评论',identity:{name:'保留昵称'}};
  const fields=articleFields(previous,{title:'Blogger 评论页',excerpt:'评论区内容',articleVerified:false});
  assert.equal(fields.excerpt,'');assert.equal(fields.summary,null);assert.equal(fields.comment,null);
  assert.throws(()=>requireArticleContext({...previous,...fields}),{code:'article_unavailable'});
  assert.doesNotThrow(()=>requireArticleContext({formKind:'profile'}));
});

test('只有已验证且未变化的文章正文可复用摘要，旧版本缓存不能直接复用',()=>{
  const source={title:'原文章',excerpt:'原文章正文',articleVerified:true};
  const previous={...source,summary:'正确摘要',comment:'正确评论'};
  assert.equal(articleFields(previous,source).summary,undefined);
  assert.equal(articleFields({...previous,articleVerified:undefined},source).summary,null);
  assert.equal(articleFields(previous,{...source,excerpt:'另一篇正文'}).summary,null);
  assert.doesNotThrow(()=>requireArticleContext(source));
});
