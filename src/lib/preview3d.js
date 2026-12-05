import * as THREE from 'three';
import {linearColor,previewBuffers} from './preview-buffers.js';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';

export function createModelPreview(container,onZoom=()=>{}) {
  const renderer=new THREE.WebGLRenderer({antialias:true,alpha:true});
  renderer.setPixelRatio(Math.min(devicePixelRatio,2));
  renderer.setClearAlpha(0);
  renderer.shadowMap.enabled=true;
  renderer.shadowMap.type=THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate=false;
  container.replaceChildren(renderer.domElement);
  renderer.domElement.setAttribute('aria-label','3D model. Drag to orbit, scroll to zoom.');
  const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(38,1,.1,1000);
  camera.up.set(0,0,1);
  const controls=new OrbitControls(camera,renderer.domElement);
  scene.add(new THREE.HemisphereLight(0xfffcf4,0xa8aba0,1.8));
  const light=new THREE.DirectionalLight(0xfff8ea,2);
  light.castShadow=true;
  light.shadow.radius=2.5;
  const shadowSize=container.clientWidth<700?1024:2048;
  light.shadow.mapSize.set(shadowSize,shadowSize);
  scene.add(light,light.target);
  const floor=new THREE.Mesh(new THREE.PlaneGeometry(1,1),new THREE.ShadowMaterial({opacity:.115,depthWrite:false}));
  floor.receiveShadow=true;
  scene.add(floor);
  let object,displayLayers,fitDistance=0;
  const viewDirection=new THREE.Vector3(.9,-1.2,1.4).normalize();
  const forward=new THREE.Vector3(),offset=new THREE.Vector3();
  const render=()=>{
    if(object){
      // Fit the depth range to the actual model even after orbiting or
      // panning. A long fixed frustum loses precision at thin color inlays.
      const {center,radius}=object.geometry.boundingSphere;
      const depth=offset.subVectors(center,camera.position).dot(camera.getWorldDirection(forward));
      camera.near=Math.max(.02,depth-radius*1.05);
      camera.far=Math.max(camera.near+1,depth+radius*3);
      camera.updateProjectionMatrix();
    }
    renderer.render(scene,camera);
  };
  controls.addEventListener('change',()=>{
    if(fitDistance)onZoom(fitDistance/controls.getDistance());
    render();
  });
  const reset=()=>{
    if(!object || !container.clientWidth || !container.clientHeight)return;
    camera.aspect=container.clientWidth/container.clientHeight;
    const sphere=object.geometry.boundingSphere;
    const verticalFov=THREE.MathUtils.degToRad(camera.fov/2);
    const halfFov=Math.min(verticalFov,Math.atan(Math.tan(verticalFov)*camera.aspect));
    fitDistance=Math.max(1,sphere.radius)/Math.sin(halfFov)*1.08;
    controls.minDistance=fitDistance/4;
    controls.maxDistance=fitDistance/.35;
    camera.updateProjectionMatrix();
    controls.target.copy(sphere.center);
    camera.position.copy(controls.target).addScaledVector(viewDirection,fitDistance);
    controls.update();
    onZoom(1);
  };
  function resize(){
    const w=container.clientWidth,h=container.clientHeight;
    if(!w||!h)return;
    renderer.setSize(w,h);
    if(object && (!fitDistance || Math.abs(controls.getDistance()/fitDistance-1)<.005))reset();
    else{
      camera.aspect=w/h;
      camera.updateProjectionMatrix();
    }
    render();
  }
  const observer=new ResizeObserver(resize);
  observer.observe(container);
  const zoom=direction=>{
    if(!fitDistance)return;
    const offset=camera.position.clone().sub(controls.target);
    const distance=THREE.MathUtils.clamp(offset.length()*(direction>0?1/1.2:1.2),controls.minDistance,controls.maxDistance);
    camera.position.copy(controls.target).add(offset.setLength(distance));
    controls.update();
  };
  return {
    set(next) {
      if(object){scene.remove(object);object.geometry.dispose();object.material.dispose();}
      let display=next.display;
      if(!display)display=previewBuffers(next.mesh,next.parts);
      const {positions,colors,indices}=display;
      displayLayers=display.layers;
      const geometry=new THREE.BufferGeometry();
      geometry.setAttribute('position',new THREE.BufferAttribute(positions,3));
      geometry.setAttribute('color',new THREE.BufferAttribute(colors,3));
      if(indices)geometry.setIndex(new THREE.BufferAttribute(indices,1));
      geometry.computeVertexNormals();
      geometry.computeBoundingSphere();
      object=new THREE.Mesh(geometry,new THREE.MeshStandardMaterial({vertexColors:true,roughness:.85,metalness:0,flatShading:true}));
      object.castShadow=object.receiveShadow=true;
      geometry.computeBoundingBox();
      const {center,radius}=geometry.boundingSphere,r=Math.max(1,radius);
      light.target.position.copy(center);
      light.position.set(-.7,-.85,1.45).normalize().multiplyScalar(3*r).add(center);
      Object.assign(light.shadow.camera,{left:-r,right:r,top:r,bottom:-r,near:r,far:5*r});
      light.shadow.camera.updateProjectionMatrix();
      light.shadow.normalBias=r*.00028;
      light.shadow.bias=-.00006;
      floor.position.set(center.x,center.y,geometry.boundingBox.min.z-THREE.MathUtils.clamp(r*.012,.6,2.4));
      floor.scale.setScalar(5*r);
      renderer.shadowMap.needsUpdate=true;
      scene.add(object);
      fitDistance=0;
      resize();
    },
    recolor(layer,hex){
      if(!displayLayers)return false;
      const attribute=object.geometry.getAttribute('color'),[r,g,b]=linearColor(hex);
      for(let index=0;index<displayLayers.length;index++)if(displayLayers[index]===layer)attribute.setXYZ(index,r,g,b);
      attribute.needsUpdate=true;
      render();
      return true;
    },reset,zoom,
    dispose(){observer.disconnect();controls.dispose();if(object){object.geometry.dispose();object.material.dispose();}floor.geometry.dispose();floor.material.dispose();light.shadow.dispose();renderer.dispose();container.replaceChildren();}
  };
}
