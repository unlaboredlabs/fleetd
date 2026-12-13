import { Color, DoubleSide, MeshBasicMaterial, ShaderMaterial } from "three";
import type { Body } from "./deviceModel";

const vertexShader = `
  varying vec3 eye;
  varying vec3 surface;
  varying vec2 local;
  void main() {
    vec4 point = modelViewMatrix * vec4(position, 1.0);
    eye = -point.xyz;
    surface = normalMatrix * normal;
    local = uv - 0.5;
    gl_Position = projectionMatrix * point;
  }
`;

const fragmentShader = `
  uniform vec3 tint;
  uniform float polish;
  uniform bool optic;
  uniform bool joint;
  varying vec3 eye;
  varying vec3 surface;
  varying vec2 local;

  float strip(float distance, float width) {
    return 1.0 - smoothstep(0.0, width, abs(distance));
  }

  void main() {
    vec3 normal = normalize(surface);
    vec3 view = normalize(eye);
    vec3 reflected = reflect(-view, normal);
    float incidence = max(dot(view, normal), 0.0);
    float rim = pow(1.0 - min(incidence, 1.0), 3.0);
    float sweep = dot(reflected, vec3(0.64, 0.76, 0.08)) - dot(eye.xy, vec2(0.004, 0.006));
    float bank = strip(sweep - 0.61, 0.31) + 0.44 * strip(sweep + 0.39, 0.19);
    float edge = strip(sweep - 0.28, 0.052) + strip(sweep + 0.77, 0.065);
    float diffuse = 0.74 + 0.17 * normal.y - 0.09 * normal.x - 0.0019 * eye.y;
    vec3 sky = vec3(0.88, 0.93, 1.0);
    vec3 metal = tint * (0.25 + 0.21 * normal.y + 0.22 * reflected.z + 0.22 * bank);
    metal += sky * (0.52 * bank + 0.38 * edge + rim * 0.32);
    vec3 color = mix(tint * diffuse + sky * (0.08 * bank + 0.08 * rim) * min(1.0, tint.b * 4.0), metal, polish);
    if (joint) {
      float gap = abs(local.y) - 0.434;
      color *= 1.0 - 0.78 * strip(gap, 0.003);
      color += sky * 0.22 * strip(gap - 0.003, 0.002);
    }
    if (optic) {
      float radius = length(local);
      float iris = strip(radius - 0.205, 0.047) + 0.65 * strip(radius - 0.296, 0.012) + 0.4 * strip(radius - 0.41, 0.014);
      vec2 spot = local - reflected.xy * 0.16;
      color = vec3(0.002, 0.003, 0.006) + iris * vec3(0.019, 0.035, 0.062);
      color += vec3(0.24, 0.42, 0.56) * strip(length(spot - vec2(-0.122, 0.085)), 0.063);
      color += vec3(0.057, 0.029, 0.13) * strip(length(spot + vec2(-0.115, 0.097)), 0.105);
      color += sky * (0.04 * bank + rim * 0.12 + 0.05 * strip(radius - 0.485, 0.021));
    }
    gl_FragColor = vec4(color, 1.0);
    #include <colorspace_fragment>
  }
`;

function finish(tint: number, polish: number, detail?: "optic" | "joint") {
  return new ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms: { tint: { value: new Color(tint) }, polish: { value: polish }, optic: { value: detail === "optic" }, joint: { value: detail === "joint" } },
  });
}

export function materials(body: Body) {
  const shadow = new MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: DoubleSide });
  shadow.forceSinglePass = true;
  return {
    shadow,
    frame: finish(body.finish.frame, 0.92),
    hinge: finish(body.finish.frame, 0.84, "joint"),
    back: finish(body.finish.back, 0.06),
    trim: finish(0x282930, 0.1),
    flash: finish(0xfff9eb, 0),
    glass: finish(0x080a0c, 0.01),
    lens: finish(0x000000, 0, "optic"),
    island: new MeshBasicMaterial({ color: 0x020304 }),
  };
}
