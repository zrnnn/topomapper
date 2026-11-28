import JSZip from 'jszip';
import {escapeXml} from './xml.js';

export async function create3mf(parts, credits = '') {
  if (!parts?.length) throw new Error('Prepare the printable map parts before exporting.');
  const assembly=parts.length+1,materialId=assembly+1,firstColorId=materialId+1;
  const colors=parts.map(({color})=>typeof color==='string'&&/^#[0-9a-f]{6}$/i.test(color)?color.toUpperCase():'#D4D6C8');
  const palette=[...new Set(colors)];
  const colorIndexes=colors.map(color=>palette.indexOf(color));
  // Some slicers read only one color from each group. Keep the color group,
  // the core material and the filament slot in sync for each printable part.
  const colorResources=palette.map((color,index)=>
    `<m:colorgroup id="${firstColorId+index}"><m:color color="${color}FF"/></m:colorgroup>`).join('');
  const materials = parts.map(({name},index) =>
    `<base name="${escapeXml(name)}" displaycolor="${colors[index]}FF"/>`).join('');
  const objects = parts.map(({name, mesh}, index) => {
    const vertices = mesh.v.map(([x,y,z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join('');
    const colorId=firstColorId+colorIndexes[index];
    const triangles=mesh.t.map(([a,b,c])=>
      `<triangle v1="${a}" v2="${b}" v3="${c}" pid="${colorId}" p1="0" p2="0" p3="0"/>`).join('');
    return `<object id="${index+1}" name="${escapeXml(name)}" type="model" pid="${materialId}" pindex="${index}"><mesh><vertices>${vertices}</vertices><triangles>${triangles}</triangles></mesh></object>`;
  }).join('');
  const components = parts.map((_, index) => `<component objectid="${index+1}"/>`).join('');
  const zip = new JSZip();
  zip.file('3D/3dmodel.model', `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02">
<metadata name="Title">Topomapper</metadata><metadata name="Application">Topomapper</metadata><metadata name="Copyright">${escapeXml(credits)}</metadata>
<resources><basematerials id="${materialId}">${materials}</basematerials>${colorResources}${objects}<object id="${assembly}" name="Topomapper" type="model"><components>${components}</components></object></resources>
<build><item objectid="${assembly}"/></build></model>`);
  // Keep named parts and match their filament slots to the exported palette.
  const partNames = parts.map(({name}, index) =>
    `<part id="${index+1}" subtype="normal_part"><metadata key="name" value="${escapeXml(name)}"/><metadata key="extruder" value="${colorIndexes[index]+1}"/></part>`).join('');
  zip.file('Metadata/model_settings.config', `<?xml version="1.0" encoding="UTF-8"?><config><object id="${assembly}"><metadata key="name" value="Topomapper"/>${partNames}</object></config>`);
  // The part assignments are slot numbers. Readers that load project
  // settings also need the matching spool palette to display those slots.
  zip.file('Metadata/project_settings.config',JSON.stringify({filament_colour:palette}));
  zip.file('[Content_Types].xml','<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="config" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/><Override PartName="/Metadata/project_settings.config" ContentType="application/json"/></Types>');
  zip.file('_rels/.rels','<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rel1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/3dmodel.model"/></Relationships>');
  // Level 4 keeps dense maps close to the default archive size while
  // spending less time compressing repeated vertices and face markup.
  return zip.generateAsync({type:'blob',compression:'DEFLATE',compressionOptions:{level:4}});
}
