import test from 'node:test';
import assert from 'node:assert/strict';
import {isMinorRoad,roadClassScale,roadPoints,roadRecord} from '../src/lib/road-style.js';
import {parseMapStage} from '../src/lib/map-parser.js';
import {defaultModel,modelInput} from '../src/lib/model.js';

test('Road hierarchy keeps one layer while scaling major and minor streets',()=>{
  assert.ok(roadClassScale('motorway')>roadClassScale('primary'));
  assert.ok(roadClassScale('primary')>roadClassScale('residential'));
  assert.equal(isMinorRoad('service'),true);
  assert.equal(isMinorRoad('secondary'),false);
  const road=roadRecord([[0,0],[1,1]],'trunk');
  assert.deepEqual(roadPoints(road),[[0,0],[1,1]]);
});

test('Tunnel tags leave the 2D paths available while 3D uses surface ways',()=>{
  const state={wMm:100,hMm:100,shape:'rect',outputMode:'2d',terrainData:{h:[0,0,0,0],delta:0},
    renderBbox:{sw:{lat:0,lng:0},ne:{lat:.01,lng:.01}}};
  const way=(id,tags)=>({id,type:'way',tags,geometry:[{lat:.002,lon:.002},{lat:.008,lon:.008}]});
  const data=parseMapStage([
    way(1,{highway:'primary',tunnel:'yes'}),way(2,{highway:'primary',bridge:'yes'}),
    way(3,{waterway:'stream',tunnel:'culvert'}),way(4,{waterway:'stream',tunnel:'no'})
  ],state);
  assert.deepEqual(data.roadLines.map(line=>!!line.underground),[true,false]);
  assert.deepEqual(data.waterLines.map(line=>!!line.underground),[true,false]);
  assert.equal(roadRecord([],undefined,undefined,{brunnel:'tunnel'}).underground,true);
  assert.equal(roadRecord([],undefined,undefined,{tunnel:true}).underground,true);
  assert.equal(roadRecord([],undefined,undefined,{brunnel:'bridge',tunnel:false}).underground,undefined);
  const print=modelInput({...state,outputMode:'3d',osmData:data},{...defaultModel(),width:100,buildings:false,rivers:true});
  assert.equal(print.roads.length,1);
  assert.equal(print.rivers.length,1);
});
