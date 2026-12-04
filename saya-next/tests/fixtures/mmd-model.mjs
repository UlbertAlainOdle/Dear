export function speechFixturePmx(texture = '', elevation = 0) {
  const chunks = [Buffer.from('PMX ')];
  const number = (value, method, length) => {
    const bytes = Buffer.alloc(length);
    bytes[method](value, 0);
    chunks.push(bytes);
  };
  const u32 = value => number(value, 'writeUInt32LE', 4);
  const f32 = (...values) => values.forEach(value => number(value, 'writeFloatLE', 4));
  const bytes = (...values) => chunks.push(Buffer.from(values));
  const text = (...values) => values.forEach(value => {
    const body = Buffer.from(value, 'utf16le');
    u32(body.length);
    chunks.push(body);
  });

  f32(2);
  bytes(8, 0, 0, 1, 1, 1, 1, 1, 1);
  text('合成口型验收', 'Synthetic mouth fixture', '', '');
  const vertices = [[-1, 0, 0], [0, .07, 0], [1, 0, 0], [0, -.07, 0]];
  u32(vertices.length);
  for (const [x, y, z] of vertices) {
    f32(x, y + elevation, z, 0, 0, -1, 0, 0);
    bytes(0, 0); // BDEF1, root bone
    f32(1);
  }
  u32(6);
  bytes(0, 2, 3, 0, 1, 2);
  u32(texture ? 1 : 0);
  if (texture) text(texture);
  u32(1);
  text('面', 'Surface');
  f32(.88, .54, .47, 1, 0, 0, 0, 0, .2, .2, .2);
  bytes(1); // double-sided material
  f32(0, 0, 0, 0, 0);
  bytes(texture ? 0 : 255, 255, 0, 1, 0); // base texture, no environment texture, shared toon
  text('');
  u32(6);
  u32(1);
  text('root', 'root');
  f32(0, 0, 0);
  bytes(255); // no parent
  u32(0);
  bytes(0, 0);
  f32(0, 1, 0);
  u32(2);
  for (const [name, elements] of [['あ', [[1, .45], [3, -.45]]], ['笑い', [[0, .2], [2, .2]]]]) {
    text(name, name);
    bytes(3, 1); // mouth panel, vertex morph
    u32(elements.length);
    for (const [index, dy] of elements) { bytes(index); f32(0, dy, 0); }
  }
  u32(0); // display frames
  u32(0); // rigid bodies
  u32(0); // constraints
  return Buffer.concat(chunks);
}

export function motionFixtureVmd() {
  const header = Buffer.alloc(54);
  header.write('Vocaloid Motion Data 0002');
  header.write('fixture', 30);
  header.writeUInt32LE(2, 50);
  const frames = [0, 30].map(tick => {
    const row = Buffer.alloc(111, 20);
    row.fill(0, 0, 47);
    row.write('root');
    row.writeUInt32LE(tick, 15);
    row.writeFloatLE(tick / 30, 19);
    row.writeFloatLE(1, 43);
    row.fill(107, 55, 63);
    return row;
  });
  return Buffer.concat([header, ...frames, Buffer.alloc(8)]);
}
