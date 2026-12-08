// SPDX-FileCopyrightText: PhonePilot contributors
// SPDX-License-Identifier: GPL-3.0-or-later
// Draw only the visible glass controls, using the decoded live preview as their texture.
function createRenderer(canvas) {
 const gl = canvas.getContext('webgl2', {alpha:true, depth:false, antialias:false, premultipliedAlpha:true});
 if (!gl) throw new Error('WebGL 2 unavailable');
 gl.disable(gl.DITHER);
 const program = gl.createProgram();
 function compile(type, source) {
   const shader = gl.createShader(type);
   gl.shaderSource(shader, source);
   gl.compileShader(shader);
   if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
   gl.attachShader(program, shader);
   gl.deleteShader(shader);
 }
 compile(gl.VERTEX_SHADER,`#version 300 es
 void main(){vec2 v=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(v*2.-1.,0.,1.);}`);
 compile(gl.FRAGMENT_SHADER,`#version 300 es
 precision highp float;
 uniform sampler2D scene;
 uniform vec2 size;
 uniform vec4 box;
 uniform float pad,scale,radius;
 uniform vec4 imageRect;
 vec3 sampleScene(vec2 xy){
   vec2 uv=(xy-imageRect.xy)/imageRect.zw;
   if(any(lessThan(uv,vec2(0.)))||any(greaterThan(uv,vec2(1.))))return vec3(.098,.125,.133);
   return texture(scene,uv).rgb;
 }
 out vec4 color;
 void main(){
   vec2 xy=vec2(gl_FragCoord.x,size.y-gl_FragCoord.y);
   vec2 p=xy-box.xy;
   float r=radius;
   vec2 d=abs(p)-box.zw+r;
   vec2 corner=max(d,0.);
   float inward=r-length(corner)-min(max(d.x,d.y),0.);
   // Integrate the silhouette across a pixel, including the outside half.
   float edgeWidth=max(fwidth(inward),1.);
   // Fade the refractive layer under the native CSS rim at the silhouette.
   float coverage=smoothstep(-.5*edgeWidth,max(1.1*scale,edgeWidth),inward);
   if(coverage<=0.)discard;
   vec2 normal=corner*sign(p)/max(length(corner),0.001);
   float t=clamp(inward/(scale*mix(7.,10.,pad)),0.,1.);
   float bend=pow(1.-t,2.35);
   vec2 source=xy-normal*bend*scale*mix(11.,16.,pad);
   float blur=mix(4.3,1.65,pad)*scale*mix(.17,1.,smoothstep(0.,.7,t));
   vec3 c=sampleScene(source)*0.16;
   for(int i=0;i<12;i++){
     float a=float(i)*2.39996;
     vec2 delta=vec2(cos(a),sin(a))*sqrt((float(i)+.5)/12.)*blur;
     c+=sampleScene(source+delta)*.07;
   }
   float lum=dot(c,vec3(.2126,.7152,.0722));
   c=mix(vec3(lum),c,1.22);
   float dim=mix(.20,.46,smoothstep(.3,.93,lum))*mix(1.,.51,pad);
   c=mix(c,vec3(.065,.083,.105),dim);
   float light=dot(normal,normalize(vec2(-.52,-.86)));
   float mm=inward/scale;
   float rim=1.-smoothstep(.15,1.9,mm);
   float glint=pow(max(light,0.),4.)+.72*pow(max(-light,0.),5.);
   c*=1.-.18*exp(-pow(abs(mm-2.05)/1.15,2.));
   c+=.039*(1.-p.y/box.w)+.092*glint*(1.-t);
   c=mix(c,vec3(1.),rim*(.09+.22*glint));
   color=vec4(c*coverage,coverage);
 }`);

 gl.linkProgram(program);
 if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
 gl.useProgram(program);
 const uniforms = Object.fromEntries(['size','imageRect','box','scale','pad','radius'].map(name=>[name,gl.getUniformLocation(program,name)]));
 gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());
 for (const parameter of [gl.TEXTURE_MIN_FILTER,gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D,parameter,gl.LINEAR);
 for (const parameter of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D,parameter,gl.CLAMP_TO_EDGE);
 let uploadedImage;
 return function paint(image, view, controls) {
   const frame = view.getBoundingClientRect();
   if (!frame.width || !frame.height) return;
   const pixelBudget=2400000;
   const scale=Math.min(window.devicePixelRatio || 1,3,Math.sqrt(pixelBudget/(frame.width*frame.height)));
   const width = Math.round(frame.width*scale), height = Math.round(frame.height*scale);
   if (canvas.width!==width || canvas.height!==height) { canvas.width=width; canvas.height=height; }
   gl.viewport(0,0,width,height);
   gl.uniform2f(uniforms.size,width,height);
   gl.uniform1f(uniforms.scale,scale);
   // Match the centered object-fit: contain used by #preview.
   const fit=Math.min(width/image.naturalWidth,height/image.naturalHeight);
   const imageWidth=image.naturalWidth*fit, imageHeight=image.naturalHeight*fit;
   gl.uniform4f(uniforms.imageRect,(width-imageWidth)/2,(height-imageHeight)/2,imageWidth,imageHeight);
   gl.disable(gl.SCISSOR_TEST);
   gl.clear(gl.COLOR_BUFFER_BIT);
   if (uploadedImage!==image) {
     gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image);
     uploadedImage=image;
   }
   gl.enable(gl.SCISSOR_TEST);
   for (const element of controls) {
     const rect=element.getBoundingClientRect();
     if (!rect.width || !rect.height || getComputedStyle(element).visibility==='hidden') continue;
     const x=(rect.left-frame.left)*scale, y=(rect.top-frame.top)*scale;
     const w=rect.width*scale, h=rect.height*scale;
     const radius=Math.min(w,h)*(element.classList.contains('combined')?.28:.5);
     gl.scissor(Math.floor(x)-2,Math.floor(height-y-h)-2,Math.ceil(w)+5,Math.ceil(h)+5);
     gl.uniform4f(uniforms.box,x+w/2,y+h/2,w/2,h/2);
     gl.uniform1f(uniforms.radius,radius);
     gl.uniform1f(uniforms.pad,element.matches('.pad,.control-strip')?1:0);
     gl.drawArrays(gl.TRIANGLES,0,3);
   }
 };
}
export function bindGlass() {
 const view=document.getElementById('viewfinder');
 const canvas=document.getElementById('optical');
 const controls=[...view.querySelectorAll('.optics,#backStage,#settingsButton,#movementBar,.pad,.control-strip,#motionEnable,#watchTarget,#reset,#mediaTools')];
 for (const element of controls) element.classList.add('glass');
 document.getElementById('release').classList.add('glass');
 for(const element of view.querySelectorAll('.review-top button,.review-top select,.transport,#retake')) element.classList.add('glass');
 const reduced=matchMedia('(prefers-reduced-transparency: reduce)');
 let paint, latestImage, failed=false;
 const fallback=()=>{ delete document.body.dataset.material; };
 reduced.addEventListener('change',fallback);
 canvas.addEventListener('webglcontextlost',()=>{failed=true; fallback()});
 function redraw(){
   const body=document.body;
   if (!latestImage || failed || reduced.matches || document.hidden || body.dataset.access!=='active' || body.dataset.studioMode!=='shoot' ||
       body.matches('.reviewing,.exporting,.stale') || view.classList.contains('editing-pads') || !document.getElementById('orientationGate').hidden) {
     fallback(); return;
   }
   try {
     paint ||= createRenderer(canvas);
     paint(latestImage,view,controls);
     body.dataset.material='gl';
   } catch(error) {
     failed=true; fallback(); console.warn('Glass rendering unavailable',error);
   }
 }
 const sizes=new ResizeObserver(redraw);
 for (const element of [view,...controls]) sizes.observe(element);
 return {frame(image){latestImage=image;redraw();},redraw};
}
