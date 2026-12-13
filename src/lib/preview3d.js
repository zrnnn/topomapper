import {tiled} from './print-layout.js';
import * as THREE from 'three';
import {linearColor,previewBuffers} from './preview-buffers.js';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';

function studioFloor(){
  const geometry=new THREE.PlaneGeometry(1,1,16,16);
  const positions=geometry.getAttribute('position'),colors=[];
  for(let i=0;i<positions.count;i++){
    const distance=Math.hypot(positions.getX(i),positions.getY(i));
    colors.push(1,1,1,1-THREE.MathUtils.smoothstep(distance,.24,.48));
  }
  geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,4));
  // Diffuse light gives the surface a matte finish. Fill light keeps the
  // contact shadow soft, and the distant edge fades into the studio sky.
  const material=new THREE.MeshLambertMaterial({
    color:0x9a9996,emissive:0xc4c2bd,vertexColors:true,transparent:true,depthWrite:false
  });
  const floor=new THREE.Mesh(geometry,material);
  floor.receiveShadow=true;
  return floor;
}

export function createModelPreview(container,onZoom=()=>{}) {
  const renderer=new THREE.WebGLRenderer({antialias:true,alpha:true});
  renderer.setPixelRatio(Math.min(devicePixelRatio,2));
  renderer.setClearAlpha(0);
  renderer.shadowMap.enabled=true;
  const blurShadows=renderer.extensions.has('EXT_color_buffer_float');
  renderer.shadowMap.type=blurShadows?THREE.VSMShadowMap:THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate=false;
  container.replaceChildren(renderer.domElement);
  renderer.domElement.setAttribute('aria-label','3D model. Drag to orbit, scroll to zoom.');
  const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(38,1,.1,1000);
  camera.up.set(0,0,1);
  const controls=new OrbitControls(camera,renderer.domElement);
  controls.maxPolarAngle=Math.PI/2;
  // Pan across the map so the orbit pivot stays above the floor at every zoom.
  controls.screenSpacePanning=false;
  scene.add(new THREE.HemisphereLight(0xfffcf4,0xa8aba0,1.67));
  const light=new THREE.DirectionalLight(0xfff8ea,2.14);
  light.castShadow=true;
  const shadowSize=container.clientWidth<700?1024:2048;
  light.shadow.radius=shadowSize*(blurShadows ? .009 : .006);
  light.shadow.mapSize.set(shadowSize,shadowSize);
  scene.add(light,light.target);
  const floor=studioFloor();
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
      const clearance=camera.position.z-floor.position.z;
      const modelNear=depth-radius*1.05;
      camera.near=Math.max(.02,clearance>0?Math.min(modelNear,clearance*.5):modelNear);
      camera.far=Math.max(camera.near+1,depth+radius*3,controls.getDistance()+floor.scale.x);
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
      if(tiled(next.layout)){
        const counts=new THREE.Vector2(next.layout.columns,next.layout.rows);
        const size=new THREE.Vector2(next.width,next.height);
        object.material.onBeforeCompile=shader=>{
          shader.uniforms.tileCounts={value:counts};shader.uniforms.mapSizeMm={value:size};
          shader.vertexShader='varying vec2 tilePosition;\n'+shader.vertexShader.replace('#include <begin_vertex>',
            '#include <begin_vertex>\n tilePosition=position.xy;');
          shader.fragmentShader='varying vec2 tilePosition; uniform vec2 tileCounts; uniform vec2 mapSizeMm;\n'+shader.fragmentShader.replace('#include <color_fragment>',`
            #include <color_fragment>
            vec2 cell=tilePosition*tileCounts/mapSizeMm;
            vec2 seam=floor(cell+0.5);
            vec2 interior=step(vec2(0.5),seam)*step(seam,tileCounts-0.5);
            vec2 edge=interior*(1.0-smoothstep(vec2(0.0),max(fwidth(cell)*1.3,vec2(0.00001)),abs(cell-seam)));
            diffuseColor.rgb*=1.0-0.38*max(edge.x,edge.y);`);
        };
      }
      object.castShadow=object.receiveShadow=true;
      geometry.computeBoundingBox();
      const {center,radius}=geometry.boundingSphere,r=Math.max(1,radius);
      light.target.position.copy(center);
      light.position.set(-.7,-.85,1.45).normalize().multiplyScalar(3*r).add(center);
      Object.assign(light.shadow.camera,{left:-r,right:r,top:r,bottom:-r,near:r,far:5*r});
      light.shadow.camera.updateProjectionMatrix();
      // Offset by about 1.5 shadow texels (2r/shadowSize each). A smaller
      // offset makes sloped terrain shadow itself in stripes (shadow acne).
      light.shadow.normalBias=3*r/shadowSize;
      light.shadow.bias=-.00006;
      floor.position.set(center.x,center.y,geometry.boundingBox.min.z-THREE.MathUtils.clamp(r*.012,.6,2.4));
      floor.scale.setScalar(52*r);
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
