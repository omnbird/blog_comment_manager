/** 品牌示例判定与人工确认边界，不模拟浏览器 DOM。 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildCommentReview,commentReviewAllowed,requireCommentReview,normalizeCommentSample} from '../extension/lib/comment-review.js';
const now = Date.UTC(2026,11,8), old = now - 8*86400000;
const sample = {name:'示例店铺',publishedAt:old,links:[{text:'品牌',url:'https://external.example'}]};

test('日记模板标题中的明确日期与昵称分开，非法或不明确日期不伪造',()=>{
  const date='2024年09月24日(火)11時02分';
  const sample=normalizeCommentSample({name:'Example Brand '+date,dateText:'Example Brand '+date,publishedAt:null});
  assert.equal(sample.name,'Example Brand');assert.equal(sample.publishedAt,new Date(2024,8,24,11,2).getTime());
  assert.equal(normalizeCommentSample({dateText:'2024年02月31日(土)11時02分'}).publishedAt,null);
  assert.equal(normalizeCommentSample({dateText:'7 days ago'}).publishedAt,undefined);
});

test('品牌昵称可继续，正文品牌链接单独展示，不替代昵称证据',()=>{
  const samples = [sample];
  const review = buildCommentReview(samples,{authorBrands:[0,0,-1,'0',99],bodyBrands:[0,9]},now);
  assert.deepEqual(review.authorBrands,[0]);assert.deepEqual(review.bodyBrands,[0]);
  assert.equal(review.status,'brand_found');
  assert.equal(commentReviewAllowed({commentReview:review}),true);
  const bodyOnly = buildCommentReview(samples,{bodyBrands:[0],checked:true},now);
  assert.equal(bodyOnly.status,'insufficient');
  assert.throws(()=>requireCommentReview({commentReview:bodyOnly}),{code:'comment_review_required'});
});

test('较早样例足够才显示未发现，日期不明、较新、检查失败均为证据不足',()=>{
  assert.equal(buildCommentReview([sample,sample,sample],{checked:true},now).status,'not_found');
  for (const samples of [[],[sample],[{...sample,publishedAt:null}],[{...sample,publishedAt:now}]])
    assert.equal(buildCommentReview(samples,{checked:true},now).status,'insufficient');
  assert.equal(buildCommentReview([sample,sample,sample],{},now).status,'insufficient');
  assert.deepEqual(buildCommentReview([{name:'',links:[]}],{authorBrands:[0],bodyBrands:[0]},now).authorBrands,[]);
});

test('只有人工明确确认才能绕过缺少品牌示例，资料页无需评论检查',()=>{
  assert.equal(commentReviewAllowed(),false);
  assert.equal(commentReviewAllowed({commentReview:{status:'insufficient',accepted:true}}),true);
  assert.equal(commentReviewAllowed({formKind:'profile'}),true);
  assert.equal(commentReviewAllowed({commentReview:{accepted:false}}),false);
});

test('只有评论框无需品牌昵称确认，字段未验证或仍有昵称栏时继续拦截',()=>{
  const manual={formValidated:true,formKind:'blog_comment',formFields:{author:false,email:false,website:false,other:false}};
  assert.equal(commentReviewAllowed(manual),true);
  assert.doesNotThrow(()=>requireCommentReview(manual));
  assert.equal(commentReviewAllowed({...manual,formValidated:false}),false);
  assert.equal(commentReviewAllowed({...manual,formFields:{...manual.formFields,author:true}}),false);
});
