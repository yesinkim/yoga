import React, {
  Suspense, useCallback, useEffect, useMemo, useRef, useState, memo,
} from "react";
import { Canvas, useThree, useFrame } from "@react-three/fiber";
import { OrbitControls, useGLTF, useProgress, Environment, Lightformer } from "@react-three/drei";
import * as THREE from "three";
import { SunPanel, SUN_POSES, toRaw, ease } from "./SunSalutation.jsx";
import { buildPoseRig, loadProxyWeights, BONE_KEYS } from "./poseRig.js";
import { FeedbackButton, FeedbackDialog, FeedbackAdmin } from "./Feedback.jsx";
import { MUSCLES, matchMuscle, musclesForAsana, BREATHING_IDS, isConnectiveTissue } from "./muscles.js";

const HIGHLIGHT = new THREE.Color("#5d8a72");
const CONTRACT = new THREE.Color("#ff6a2b"); // 수축(힘 쓰는 근육) — 주황
const STRETCH = new THREE.Color("#2f9bff");  // 신장(늘어나는 근육) — 파랑
const PEEL_GHOST = new THREE.Color("#c86b5a"); // 벗기기 미리보기(호버) 붉은 기
// three는 visible=false 여도 raycast 하므로, 숨긴 메시는 raycast 자체를 꺼서
// 클릭이 통과해 안쪽 근육이 잡히게 한다. 복원 시 원래 raycast로 되돌린다.
const NOOP_RAYCAST = () => {};
const MESH_RAYCAST = THREE.Mesh.prototype.raycast;
const SKIN_RAYCAST = THREE.SkinnedMesh.prototype.raycast; // 포즈용으로 스키닝된 메시

// Draco 압축 glb 디코더 경로 (public/draco/, 로컬 호스팅 → 오프라인 동작)
const DRACO_PATH = `${import.meta.env.BASE_URL}draco/`;

// 레이어별 아틀라스 톤 틴트 (실제 모델 머티리얼이 창백해 레이어 구분이 약함 → 덧입힘)
const LAYER_TINT = {
  muscle: "#b0463c",   // 생크림빛 근육
  skeleton: "#e8dcc1", // 아이보리 뼈
  surface: "#d8a98c",  // 피부
};
const FASCIA_TINT = "#cdd2cb"; // 근막(반투명 진주빛)
// 메시 이름 기반 미세한 명도 변화 → 단색 덩어리로 안 보이게
function shade(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) & 0xffff;
  return 0.84 + (h % 1000) / 1000 * 0.30; // 0.84 ~ 1.14
}

// 바깥 → 안쪽 순서. surface(피부)는 있으면 쓰고 없으면 건너뜀.
const LAYER_ORDER = ["surface", "muscle", "skeleton"];
const LAYER_FILES = {
  surface: "/models/surface.glb",   // 선택 (없어도 됨)
  muscle: "/models/muscles.glb",    // 필수
  skeleton: "/models/skeleton.glb", // 필수
};

// 레이어 표시/숨김 눈 아이콘
function Eye({ open }) {
  return (
    <svg className="eye" viewBox="0 0 20 14" width="18" height="14" aria-hidden="true">
      {open ? (
        <>
          <path d="M1 7s3.2-5 9-5 9 5 9 5-3.2 5-9 5-9-5-9-5Z" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="10" cy="7" r="2.4" fill="currentColor" />
        </>
      ) : (
        <>
          <path d="M1 7s3.2-5 9-5 9 5 9 5-3.2 5-9 5-9-5-9-5Z" fill="none" stroke="currentColor" strokeWidth="1.3" opacity=".55" />
          <path d="M3 12 17 2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}

// ── 레이어 하나를 로드하는 컴포넌트 (없는 파일이면 조용히 패스) ──────────────
class LayerBoundary extends React.Component {
  constructor(p) { super(p); this.state = { failed: false }; }
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onMissing?.(); }
  render() { return this.state.failed ? null : this.props.children; }
}

function LayerLoader({ url, layerKey, isMuscle, register, onPick, onHover }) {
  const gltf = useGLTF(url, DRACO_PATH);
  const cloned = useMemo(() => {
    const scene = gltf.scene.clone(true);
    const meshes = [];
    const fasciaMeshes = [];
    const tint = LAYER_TINT[layerKey];
    scene.traverse((o) => {
      if (!o.isMesh) return;
      // 근육 레이어의 근막·널힘줄·인대는 별도 "근막" 레이어로 (클릭은 통과시켜 근육이 잡히게)
      if (isMuscle && isConnectiveTissue(o.name)) {
        o.material = o.material.clone();
        o.material.transparent = true;
        o.material.depthWrite = false;
        o.userData.alwaysTransparent = true; // 근막은 얇은 시트라 늘 반투명
        if (o.material.emissive) { o.material.emissive.set(0x000000); o.material.emissiveIntensity = 0; }
        if (o.material.color) o.material.color.set(FASCIA_TINT).multiplyScalar(shade(o.name || "f"));
        o.material.opacity = 0;
        o.visible = false;
        o.raycast = () => {};
        o.userData.baseColor = o.material.color.clone();
        o.userData.baseEmissive = new THREE.Color(0x000000);
        o.userData.muscleId = null;
        fasciaMeshes.push(o);
        return;
      }
      // 뼈 레이어엔 근육·근막·힘줄·인대가 섞여 몸을 감싼다 → 숨겨 실제 뼈만 남김 (연골은 유지)
      if (layerKey === "skeleton" && (/muscle|bursa/i.test(o.name) || isConnectiveTissue(o.name))) {
        o.visible = false;
        o.raycast = () => {};
        return;
      }
      o.material = o.material.clone();
      o.material.transparent = true;
      o.material.depthWrite = true;
      // Z-Anatomy 재질엔 흰색 emissive가 구워져 있어 색을 덮어씀 → 끔
      if (o.material.emissive) {
        o.material.emissive.set(0x000000);
        o.material.emissiveIntensity = 0;
      }
      if (tint && o.material.color) {
        o.material.color.set(tint).multiplyScalar(shade(o.name || layerKey));
        if (isMuscle) {
          // 인접 근육이 구분되도록 채도·명도에 살짝 변주를 준다
          const hsl = {}; o.material.color.getHSL(hsl);
          const j = (shade(o.name || "") - 0.84) / 0.30; // 0~1
          o.material.color.setHSL(hsl.h, Math.min(1, hsl.s * (1.02 + j * 0.16)), hsl.l * (0.9 + j * 0.16));
        }
        if ("roughness" in o.material) o.material.roughness = isMuscle ? 0.52 : 0.7; // 근육은 촉촉하게
        if ("metalness" in o.material) o.material.metalness = 0.0;
        if ("envMapIntensity" in o.material) o.material.envMapIntensity = isMuscle ? 0.55 : 0.3;
      }
      o.userData.baseColor = o.material.color.clone();
      o.userData.baseEmissive = new THREE.Color(0x000000);
      const matched = isMuscle ? matchMuscle(o.name) : null;
      o.userData.muscleId = matched ? matched.id : null;
      meshes.push(o);
    });
    return { scene, meshes, fasciaMeshes };
  }, [gltf, isMuscle, layerKey]);

  useEffect(() => {
    register(layerKey, cloned);
    if (layerKey === "muscle" && cloned.fasciaMeshes.length) {
      register("fascia", { meshes: cloned.fasciaMeshes });
    }
  }, [cloned, layerKey, register]);

  const handlers = isMuscle
    ? {
        onClick: (e) => { e.stopPropagation(); onPick(e.object, e); },
        onPointerOver: (e) => { e.stopPropagation(); onHover(e.object); },
        onPointerMove: (e) => { e.stopPropagation(); onHover(e.object); },
        onPointerOut: () => onHover(null),
      }
    : {};

  return <primitive object={cloned.scene} {...handlers} />;
}

// 로드된 레이어 전체를 원점에 재중심화 + 카메라를 정면 중앙으로 맞춤
// (자동 프레이밍이 모델을 화면 위쪽에 잡던 문제 해결)
function Rig({ children, ready, homeRef }) {
  const ref = useRef();
  const { camera, controls } = useThree();
  useEffect(() => {
    const g = ref.current;
    if (!g) return;
    g.position.set(0, 0, 0);
    g.updateWorldMatrix(true, true);
    const box = new THREE.Box3().setFromObject(g);
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    g.position.set(-center.x, -center.y, -center.z); // bbox 중심 → 원점
    const fov = (camera.fov * Math.PI) / 180;
    const dist = (Math.max(size.y, size.x * 1.4) / 2) / Math.tan(fov / 2) * 1.28;
    camera.position.set(0, 0, dist);
    if (homeRef) homeRef.current = { dist };
    camera.near = dist / 100;
    camera.far = dist * 100;
    camera.updateProjectionMatrix();
    if (controls) { controls.target.set(0, 0, 0); controls.update(); }
  }, [ready, camera, controls]);
  return <group ref={ref}>{children}</group>;
}

// 태양경배 중엔 해부 모델 자체를 굽힌다. 처음 켤 때 한 번 자동 스키닝(1~2초).
const REST_RAW = Object.fromEntries(BONE_KEYS.map((k) => [k, 0]));
function AnatomyPoser({ layersRef, active, pose, roles, ready, onState }) {
  const rig = useRef(null);
  const cur = useRef(REST_RAW), from = useRef(REST_RAW), to = useRef(REST_RAW), t = useRef(1);
  const [built, setBuilt] = useState(false);
  const { camera, controls } = useThree();
  const rolesRef = useRef(null); rolesRef.current = active ? roles : null;
  const act = useRef(0); // 수축 힘 표시 세기(동작이 바뀔 때 0→1로 차오름)
  if (import.meta.env.DEV && typeof window !== "undefined") window.__poser = { camera, controls, rig };
  useEffect(() => {
    if (!active || rig.current) return;
    const L = layersRef.current;
    if (!L.muscle || !L.skeleton) return;
    onState("rigging");
    let cancelled = false;
    const id = setTimeout(async () => {
      try {
        // Blender 프록시 Bone Heat 웨이트(약 1.2MB). 실패하면 계산한 웨이트로 대체. ?noproxy 로 끌 수 있음
        let grid = null;
        if (!new URLSearchParams(window.location.search).has("noproxy")) {
          grid = await loadProxyWeights(`${import.meta.env.BASE_URL}models/proxy_weights.bin`).catch(() => null);
        }
        if (cancelled) return;
        rig.current = buildPoseRig(L, { grid });
        setBuilt(true); onState("ready");
      } catch (e) { console.error(e); onState("error"); }
    }, 80);
    return () => { cancelled = true; clearTimeout(id); };
  }, [active, ready, layersRef, onState]);
  useEffect(() => { // 나중에 로드된 레이어(피부)도 뼈대에 붙인다
    if (!rig.current) return;
    rig.current.skinNew(layersRef.current);
    rig.current.apply(cur.current);
  }, [ready, layersRef]);
  useEffect(() => {
    if (!rig.current) return;
    from.current = cur.current;
    to.current = active ? toRaw(pose) : REST_RAW;
    t.current = 0;
    act.current = 0;
  }, [active, pose, built]);
  const restDist = useRef(null);
  useEffect(() => { // 동작이 잘 보이도록 옆(3/4) 시점으로, 끄면 원래 정면으로
    if (!controls) return;
    if (active) {
      if (restDist.current == null) restDist.current = camera.position.distanceTo(controls.target);
      // 세로로 좁은 화면(모바일)에서도 옆으로 긴 자세(다운독 등)가 다 들어오게 화면 비율로 거리 계산
      const v = Math.tan((camera.fov * Math.PI) / 360);
      const d = Math.max(1.4 / v, 1.05 / (v * camera.aspect));
      camera.position.set(d * 0.8, d * 0.1, d * 0.58);
    } else if (restDist.current != null) {
      camera.position.set(0, 0, restDist.current);
      restDist.current = null;
    }
    controls.target.set(0, 0, 0);
    controls.update();
  }, [active, camera, controls]);
  useFrame((_, dt) => {
    if (!rig.current || t.current >= 1.6) return;  // 1까지 자세 보간, 1.6까지 카메라 따라가기
    t.current = Math.min(1.6, t.current + dt / 1.1);
    const e = ease(Math.min(1, t.current)), a = from.current, b = to.current, c = {};
    for (const k of BONE_KEYS) c[k] = (a[k] || 0) + ((b[k] || 0) - (a[k] || 0)) * e;
    cur.current = c;
    rig.current.apply(c);
    act.current = active ? e : 0;
    rig.current.updateMuscles(rolesRef.current, act.current); // 근육 길이 변화 → 굵기 변화
    if (controls) { // 자세 중심을 따라 시선 높이를 옮긴다(궤도 각도는 유지)
      // 위쪽 상단 바에 가리지 않게 시선을 자세 중심보다 살짝 위로 → 모델이 화면에서 조금 아래로
      const lift = camera.position.distanceTo(controls.target) * Math.tan((camera.fov * Math.PI) / 360) * 0.14;
      const ty = active ? rig.current.worldCenter().y + lift : 0;
      const dy = (ty - controls.target.y) * Math.min(1, dt * 4);
      controls.target.y += dy; camera.position.y += dy;
      controls.update();
    }
  });
  return null;
}

// 카메라를 부드럽게 옮긴다(근육 찾아가기·시점 초기화). apiRef.current.flyTo(pos, target)
function CameraDirector({ apiRef, onUserMove }) {
  const { camera, controls } = useThree();
  const anim = useRef(null);
  useEffect(() => {
    apiRef.current = {
      camera, controls,
      flyTo(pos, target, dur = 0.9) {
        if (!controls) return;
        anim.current = { p0: camera.position.clone(), t0: controls.target.clone(), p1: pos.clone(), t1: target.clone(), t: 0, dur };
      },
    };
    if (!controls) return;
    const stop = () => { anim.current = null; onUserMove(); }; // 사용자가 직접 돌리면 애니메이션 중단
    controls.addEventListener("start", stop);
    return () => controls.removeEventListener("start", stop);
  }, [camera, controls, apiRef, onUserMove]);
  useFrame((_, dt) => {
    const a = anim.current;
    if (!a) return;
    a.t = Math.min(1, a.t + dt / a.dur);
    const e = ease(a.t);
    camera.position.lerpVectors(a.p0, a.p1, e);
    controls.target.lerpVectors(a.t0, a.t1, e);
    controls.update();
    if (a.t >= 1) anim.current = null;
  });
  return null;
}

// 태양경배 수축 근육 맥박 — applyView가 userData.pulse를 켠 메시의 발광 세기를 출렁이게
function Pulse({ layersRef }) {
  useFrame(({ clock }) => {
    const meshes = layersRef.current.muscle?.meshes;
    if (!meshes) return;
    const k = 0.5 + 0.5 * Math.sin(clock.elapsedTime * 3.2); // 약 2초에 한 번
    for (const m of meshes) {
      if (m.userData.pulse) m.material.emissiveIntensity = 0.25 + 0.75 * k;
    }
  });
  return null;
}

// 목표 불투명도(userData.tOpacity)로 매 프레임 부드럽게 수렴 → 벗기기·레이어 전환이 페이드로
// 완전히 불투명한 메시는 '불투명' 목록으로 그린다 — 반투명은 매 프레임 거리 정렬·겹쳐 그리기라 훨씬 무겁다
function setOpaque(m, op) {
  const tr = op < 0.995 || m.userData.alwaysTransparent;
  if (m.material.transparent !== tr) { m.material.transparent = tr; m.material.needsUpdate = true; }
}
function Tween({ layersRef }) {
  useFrame((_, dt) => {
    if (!tweenDirty) return;
    let moving = false;
    const layers = layersRef.current;
    const k = 1 - Math.pow(0.0015, Math.min(dt, 0.05)); // 프레임레이트 독립 감쇠
    for (const key in layers) {
      const meshes = layers[key]?.meshes;
      if (!meshes) continue;
      for (const m of meshes) {
        const t = m.userData.tOpacity;
        if (t === undefined) continue;
        const cur = m.material.opacity;
        const next = Math.abs(cur - t) < 0.004 ? t : cur + (t - cur) * k;
        if (next !== cur) { m.material.opacity = next; setOpaque(m, next); }
        if (next !== t) moving = true;
        m.visible = next > 0.02 || t > 0.02;
      }
    }
    if (!moving) tweenDirty = false;
  });
  return null;
}

function Scene({ register, onPick, onHover, present, fitKey, layers, homeRef }) {
  return (
    <Rig ready={fitKey} homeRef={homeRef}>
      {layers.map((key) => (
        <Suspense key={key} fallback={null}>
          <LayerBoundary onMissing={() => present(key, false)}>
            <LayerLoader
              url={LAYER_FILES[key]}
              layerKey={key}
              isMuscle={key === "muscle"}
              register={register}
              onPick={onPick}
              onHover={onHover}
            />
          </LayerBoundary>
        </Suspense>
      ))}
    </Rig>
  );
}

// ── 레이어 체크박스(피부/근육/뼈) + 하이라이트 → 불투명도 ────────────────────
// vis = {surface, muscle, skeleton} 각 레이어 표시 여부.
// 겹칠 때 바깥 레이어는 반투명하게 해서 안쪽이 비쳐 보이게 한다.
// focusIds(Set)가 있으면 그 근육들만 강조, selectedId 하나면 단일 강조.
// op을 목표 불투명도(userData.tOpacity)로 기록하면 Tween이 매 프레임 부드럽게 따라간다.
// Tween이 할 일이 있는지(없으면 매 프레임 메시 2천여 개 검사를 건너뜀)
let tweenDirty = true;
function setTarget(m, op) {
  if (m.userData.tOpacity === undefined) { m.material.opacity = op; setOpaque(m, op); } // 첫 적용은 스냅(로드 깜빡임 방지)
  if (m.userData.tOpacity !== op) tweenDirty = true;
  m.userData.tOpacity = op;
  m.material.depthWrite = op > 0.6;
}
function applyView(layers, vis, selectedId, focusIds, hidden, peelHover, focusRole, pulse) {
  const focusing = focusIds && focusIds.size > 0;
  const deeperThanSurface = vis.muscle || vis.skeleton;

  // 선택한 근육이 작으면(눈·후두·손발 근육 등) 나머지를 더 투명하게 해서 안쪽이 보이게
  let dimOthers = 0.3;
  if (selectedId && !focusing && layers.muscle) {
    let r = 0;
    for (const m of layers.muscle.meshes) {
      if (m.userData.muscleId !== selectedId) continue;
      if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
      r = Math.max(r, m.geometry.boundingSphere.radius * m.matrixWorld.getMaxScaleOnAxis());
    }
    if (r > 0 && r < 0.07) dimOthers = 0.12;
  }

  for (const key of LAYER_ORDER) {
    const layer = layers[key];
    if (!layer) continue;
    let base = vis[key] ? 1 : 0;
    if (key === "surface" && vis.surface && deeperThanSurface) base = 0.35; // 피부는 반투명
    if (key === "muscle" && vis.muscle && vis.skeleton) base = 0.55;        // 근육+뼈 → x-ray

    layer.meshes.forEach((m) => {
      if (key === "muscle" && hidden && hidden.has(m)) { // 개별 벗기기 → 페이드 아웃
        setTarget(m, 0);
        m.material.depthWrite = false;
        m.raycast = NOOP_RAYCAST; // 즉시 클릭 통과(뒤 근육 잡히게)
        if (m.material.emissive) {
          m.material.emissive.copy(m.userData.baseEmissive);
          m.material.emissiveIntensity = m.userData.baseEmissive.getHex() ? 1 : 0;
        }
        return;
      }
      if (key === "muscle") m.raycast = m.isSkinnedMesh ? SKIN_RAYCAST : MESH_RAYCAST;
      let op = base;
      let hl = false;
      let role = null; // 태양경배: "c" 수축 / "s" 신장
      if (key === "muscle") {
        const id = m.userData.muscleId;
        if (focusing) {
          if (id && focusIds.has(id)) { op = Math.max(base, 0.95); hl = true; role = focusRole?.get(id) || null; }
          else { op = base * 0.07; }
        } else if (selectedId) {
          if (id === selectedId) { op = Math.max(base, 0.95); hl = true; } // 선택 근육 강조
          else { op = base * dimOthers; }                                  // 나머지는 디밍해 도드라지게
        }
      }
      // 벗기기 모드에서 호버 중인 근육 → 유령처럼 비쳐 아래 층 미리보기
      const ghost = key === "muscle" && peelHover && m === peelHover;
      if (ghost) op = Math.min(op, 0.16);
      setTarget(m, op);
      m.userData.pulse = !!(pulse && role === "c" && selectedId !== m.userData.muscleId); // 수축 근육만 맥박
      if (m.material.emissive) {
        if (hl && role && selectedId !== m.userData.muscleId) {
          m.material.emissive.copy(role === "c" ? CONTRACT : STRETCH);
          m.material.emissiveIntensity = role === "c" ? 0.6 : 0.8;
        } else if (hl) {
          m.material.emissive.copy(HIGHLIGHT);
          m.material.emissiveIntensity = 0.6;
        } else if (ghost) {
          m.material.emissive.copy(PEEL_GHOST);
          m.material.emissiveIntensity = 0.55;
        } else {
          m.material.emissive.copy(m.userData.baseEmissive);
          m.material.emissiveIntensity = m.userData.baseEmissive.getHex() ? 1 : 0;
        }
      }
    });
  }

  // 근막 레이어 (근육 glb에서 분리한 근막·힘줄·널힘줄). 얇은 시트라 반투명.
  if (layers.fascia) {
    const others = vis.surface || vis.muscle || vis.skeleton;
    const fbase = vis.fascia ? (others ? 0.4 : 0.72) : 0;
    layers.fascia.meshes.forEach((m) => {
      setTarget(m, fbase);
      m.material.depthWrite = false;
    });
  }
}

// ── 메인 ────────────────────────────────────────────────────────────────────
export default function App() {
  const layersRef = useRef({});           // key -> {scene, meshes}
  const [present, setPresent] = useState({ surface: true, muscle: true, skeleton: true });
  const [ready, setReady] = useState(0);  // 레이어 등록될 때마다 +1
  const [surfaceOn, setSurfaceOn] = useState(false); // 피부 표시
  const [surfaceWanted, setSurfaceWanted] = useState(false); // 피부 glb는 처음 켤 때 받는다
  useEffect(() => { if (surfaceOn) setSurfaceWanted(true); }, [surfaceOn]);
  const loadLayers = LAYER_ORDER.filter((k) => k !== "surface" || surfaceWanted);
  const [fasciaOn, setFasciaOn] = useState(false);   // 근막 표시
  const [muscleOn, setMuscleOn] = useState(true);    // 근육 표시
  const [boneOn, setBoneOn] = useState(false);       // 뼈 표시
  const [selected, setSelected] = useState(null); // muscle obj | {raw} | null
  const [cardExpanded, setCardExpanded] = useState(false); // 모바일 카드 펼침(기본 접힘)
  useEffect(() => { setCardExpanded(false); }, [selected]); // 새 선택마다 접힌 상태로
  const [focus, setFocus] = useState(null); // { kind, title, sub, ids:Set, list:[muscle] } | null
  const [hovering, setHovering] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false); // 받은 제안 목록 패널
  // 수정 제안 기능은 기본 숨김. URL ?edit 또는 단축키(Alt+Shift+E)로만 노출.
  const [editMode, setEditMode] = useState(() =>
    typeof window !== "undefined" && new URLSearchParams(window.location.search).has("edit"));
  useEffect(() => {
    const onKey = (e) => {
      if (e.altKey && e.shiftKey && (e.key === "E" || e.key === "e")) setEditMode((v) => !v);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const [peelMode, setPeelMode] = useState(false);   // 클릭으로 근육 벗기기
  const peelRef = useRef(false);                      // onPick 안정 콜백용
  const controlsRef = useRef();                       // OrbitControls
  const [panHeld, setPanHeld] = useState(false);      // Spacebar 이동 모드

  // Spacebar 누르는 동안 좌드래그 = 위치 이동(pan), 떼면 회전으로 복귀
  useEffect(() => {
    const setLeft = (mode) => {
      const c = controlsRef.current;
      if (c && c.mouseButtons) c.mouseButtons.LEFT = mode;
    };
    const down = (e) => {
      if (e.code === "Space" && !e.repeat &&
          !(e.target instanceof HTMLElement && e.target.matches("input,textarea,select"))) {
        e.preventDefault();
        setPanHeld(true);
        setLeft(THREE.MOUSE.PAN);
      }
    };
    const up = (e) => {
      if (e.code === "Space") { setPanHeld(false); setLeft(THREE.MOUSE.ROTATE); }
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); };
  }, []);
  const hiddenRef = useRef(new Set());                // 벗겨진(숨긴) 메시들
  const peelStackRef = useRef([]);                    // [{ko, meshes}] 벗기기 이력(되돌리기용)
  const [peelCount, setPeelCount] = useState(0);      // 벗긴 근육 수(재렌더/버튼용)
  const [lastPeel, setLastPeel] = useState(null);     // {ko} 최근 벗김 알림(토스트)
  const peelToastTimer = useRef();

  const register = useCallback((key, payload) => {
    layersRef.current[key] = payload;
    if (import.meta.env.DEV && typeof window !== "undefined") window.__layers = layersRef.current;
    setReady((n) => n + 1);
  }, []);
  const markAbsent = useCallback((key, val) => {
    setPresent((p) => (p[key] === val ? p : { ...p, [key]: val }));
  }, []);

  // 호버 대상(벗기기 미리보기용). 근육 위 포인터 이동 시 갱신.
  const peelHoverRef = useRef(null);
  const [peelHoverTick, setPeelHoverTick] = useState(0);
  const setPeelHover = (next) => {
    if (peelHoverRef.current !== next) { peelHoverRef.current = next; setPeelHoverTick((t) => t + 1); }
  };
  const onHover = useCallback((obj) => {
    setHovering(!!obj);
    setPeelHover(peelRef.current && obj ? obj : null);
  }, []);

  // 벗긴 근육 이름 알림(토스트) — 잠시 후 자동 사라짐
  const flashPeel = useCallback((ko) => {
    setLastPeel({ ko, at: Date.now() });
    clearTimeout(peelToastTimer.current);
    peelToastTimer.current = setTimeout(() => setLastPeel(null), 3600);
  }, []);

  // 벗기기 커밋 — 새로 숨기는 메시만 이력에 쌓고 알림
  const commitPeel = useCallback((ko, meshes) => {
    const fresh = meshes.filter((mm) => !hiddenRef.current.has(mm));
    if (!fresh.length) return;
    fresh.forEach((mm) => hiddenRef.current.add(mm));
    peelStackRef.current.push({ ko, meshes: fresh });
    setPeelCount(peelStackRef.current.length);
    flashPeel(ko);
  }, [flashPeel]);

  const peelOff = useCallback((obj) => {           // 클릭한 메시 한 겹 벗기기
    setPeelHover(null);
    const m = matchMuscle(obj.name);
    commitPeel(m ? m.ko : (obj.name || "근육"), [obj]);
  }, [commitPeel]);

  // 특정 근육 전체(양쪽·여러 메시) 벗기기 — 정보 카드의 '벗기기' 버튼에서 호출
  const peelMuscle = useCallback((muscle) => {
    const meshes = (layersRef.current.muscle?.meshes || [])
      .filter((mm) => mm.userData.muscleId === muscle.id);
    if (!meshes.length) return;
    commitPeel(muscle.ko, meshes);
    setSelected(null);                             // 카드 닫아 아래 층이 보이게
  }, [commitPeel]);

  const onPick = useCallback((obj, e) => {
    // 벗기기 모드이거나 Alt+클릭이면 벗기기, 아니면 정보 선택
    if (peelRef.current || (e && (e.altKey || e.metaKey))) { peelOff(obj); return; }
    const m = matchMuscle(obj.name);
    setSelected(m || { raw: obj.name });
  }, [peelOff]);

  // 벗기기 모드 토글
  const togglePeel = useCallback(() => {
    setPeelMode((p) => {
      const next = !p;
      peelRef.current = next;
      if (next) { setSelected(null); setMuscleOn(true); setBoneOn(false); } // 근육 전체 불투명하게
      else setPeelHover(null);
      return next;
    });
  }, []);
  // 마지막으로 벗긴 근육 한 겹 되돌리기
  const undoPeel = useCallback(() => {
    const op = peelStackRef.current.pop();
    if (!op) return;
    op.meshes.forEach((mm) => hiddenRef.current.delete(mm));
    setPeelCount(peelStackRef.current.length);
    setLastPeel(null);
  }, []);
  // 벗긴 근육 전체 복원
  const restorePeeled = useCallback(() => {
    hiddenRef.current.clear();
    peelStackRef.current = [];
    setPeelHover(null);
    setPeelCount(0);
    setLastPeel(null);
  }, []);

  // 아사나 클릭 → 그 아사나에 동원되는 근육 전체 하이라이트(역방향)
  const focusAsana = useCallback((ko, sa) => {
    const list = musclesForAsana(sa);
    if (!list.length) return;
    setSunOn(false);
    setFocus({ kind: "asana", title: ko, sub: sa, ids: new Set(list.map((m) => m.id)), list });
  }, []);

  // 수리야나마스카라 — 마네킹이 동작을 보여 주고, 동작별 동원 근육을 해부 모델에 강조
  const [sunOn, setSunOn] = useState(false);
  const [sunStep, setSunStep] = useState(0);
  const [sunPlaying, setSunPlaying] = useState(true);
  const [poseState, setPoseState] = useState("idle"); // idle | rigging | ready | error
  const toggleSun = useCallback(() => {
    setSunOn((on) => {
      if (on) { setFocus(null); return false; }
      setSunStep(0); setSunPlaying(true); setFbCollapsed(true);
      setSelected(null); setMuscleOn(true); setBoneOn(false);
      return true;
    });
  }, []);
  useEffect(() => {
    if (!sunOn) return;
    const s = SUN_POSES[sunStep];
    const pick = (ids) => ids.map((id) => MUSCLES.find((m) => m.id === id)).filter(Boolean);
    const role = new Map([...s.contract.map((id) => [id, "c"]), ...s.stretch.map((id) => [id, "s"])]);
    setFocus({
      kind: "sun", title: s.ko, sub: `${sunStep + 1}/${SUN_POSES.length} · ${s.breath}`,
      ids: new Set(s.ids), list: [...pick(s.contract), ...pick(s.stretch)], role,
      contract: pick(s.contract), stretch: pick(s.stretch),
    });
  }, [sunOn, sunStep]);
  const clearFocus = useCallback(() => { setFocus(null); setSunOn(false); }, []);
  const [fbCollapsed, setFbCollapsed] = useState(false); // 상단 강조 바 접기
  const [pulseOn, setPulseOn] = useState(true); // 수축 근육 맥박 애니메이션(보고 뺄지 결정)
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  // 관리 페이지: 주소에 ?feedback 이 있으면 받은 피드백 목록
  const [feedbackAdmin, setFeedbackAdmin] = useState(() =>
    typeof window !== "undefined" && new URLSearchParams(window.location.search).has("feedback"));

  // ── 카메라: 근육 찾아가기 / 처음 시점 ──
  const homeRef = useRef(null);            // Rig가 정한 정면 거리
  const camApi = useRef(null);
  const [viewMoved, setViewMoved] = useState(false);
  const markViewMoved = useCallback(() => setViewMoved(true), []);
  useEffect(() => { setViewMoved(false); }, [sunOn]);
  const sideView = (cam) => { // 태양경배 옆(3/4) 시점 — AnatomyPoser와 같은 계산
    const v = Math.tan((cam.fov * Math.PI) / 360);
    const d = Math.max(1.4 / v, 1.05 / (v * cam.aspect));
    return new THREE.Vector3(d * 0.8, d * 0.1, d * 0.58);
  };
  const resetView = useCallback(() => {
    const api = camApi.current;
    if (!api?.controls) return;
    const pos = sunOn ? sideView(api.camera) : new THREE.Vector3(0, 0, homeRef.current?.dist || 4);
    api.flyTo(pos, new THREE.Vector3(0, 0, 0));
    setViewMoved(false);
  }, [sunOn]);
  const focusMuscle = useCallback((id) => {
    const api = camApi.current;
    const all = layersRef.current.muscle?.meshes || [];
    const ms = all.filter((m) => m.userData.muscleId === id && !hiddenRef.current.has(m));
    if (!api?.controls || !ms.length) return;
    const box = new THREE.Box3(), sp = new THREE.Sphere(), r3 = new THREE.Vector3();
    for (const m of ms) {
      if (m.isSkinnedMesh) { m.computeBoundingSphere(); sp.copy(m.boundingSphere); }
      else { if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere(); sp.copy(m.geometry.boundingSphere); }
      sp.applyMatrix4(m.matrixWorld);
      r3.setScalar(sp.radius);
      box.expandByPoint(sp.center.clone().add(r3)); box.expandByPoint(sp.center.clone().sub(r3));
    }
    const center = box.getCenter(new THREE.Vector3());
    const radius = box.getSize(new THREE.Vector3()).length() / 2;
    const cam = api.camera;
    // 보는 방향: 선 자세면 근육이 몸의 어느 면(앞·뒤·옆)에 있는지로, 자세 중이면 지금 방향 유지
    let dir = cam.position.clone().sub(api.controls.target).normalize();
    const h = new THREE.Vector3(center.x, 0, center.z);
    if (!sunOn && h.length() > 0.03) dir = h.normalize().setY(0.18).normalize();
    const v = Math.tan((cam.fov * Math.PI) / 360);
    const d = Math.min(Math.max((radius * 1.7) / v, 0.45), (homeRef.current?.dist || 4) * 0.9);
    // 카드(데스크톱 오른쪽)·하단 시트(모바일)가 가리지 않게 근육을 비켜서 잡는다
    const target = center.clone();
    const right = new THREE.Vector3().crossVectors(dir.clone().negate(), cam.up).normalize();
    if (window.innerWidth <= 760) target.y -= d * v * 0.4;
    else target.addScaledVector(right, d * v * cam.aspect * 0.28);
    api.flyTo(target.clone().addScaledVector(dir, d), target);
    setViewMoved(true);
  }, [sunOn]);
  // 목록(검색·칩)에서 고른 근육은 카메라가 찾아간다. 모델을 직접 클릭한 경우는 이미 보이므로 그대로.
  const pickFromList = useCallback((m) => {
    setSelected(m);
    requestAnimationFrame(() => focusMuscle(m.id));
  }, [focusMuscle]);

  // 태양경배 중 ← → 로 동작 넘기기
  useEffect(() => {
    if (!sunOn) return;
    const onKey = (e) => {
      if (e.target instanceof HTMLElement && e.target.matches("input,textarea,select")) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      setSunPlaying(false);
      setSunStep((i) => (i + (e.key === "ArrowRight" ? 1 : -1) + SUN_POSES.length) % SUN_POSES.length);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sunOn]);

  // 호흡근 모드 토글
  const toggleBreathing = useCallback(() => {
    setSunOn(false);
    setFocus((f) => {
      if (f?.kind === "breath") return null;
      const list = MUSCLES.filter((m) => BREATHING_IDS.includes(m.id))
        .sort((a, b) => BREATHING_IDS.indexOf(a.id) - BREATHING_IDS.indexOf(b.id));
      return { kind: "breath", title: "호흡근", sub: "", ids: new Set(BREATHING_IDS), list };
    });
    setMuscleOn(true); // 근육이 보이도록
  }, []);

  // 레이어 토글 / selected / focus / 벗기기 / 레이어 변동 시 머티리얼 갱신
  useEffect(() => {
    applyView(layersRef.current, { surface: surfaceOn, fascia: fasciaOn, muscle: muscleOn, skeleton: boneOn },
      selected?.id, focus?.ids, hiddenRef.current, peelHoverRef.current, focus?.role, pulseOn);
  }, [surfaceOn, fasciaOn, muscleOn, boneOn, selected, focus, peelCount, ready, peelHoverTick, pulseOn]);

  const layerCount = LAYER_ORDER.filter((k) => layersRef.current[k]).length;
  // 화면 맞춤은 근육·뼈가 들어올 때만(나중에 피부가 로드돼도 카메라가 튀지 않게)
  const coreLoaded = ["muscle", "skeleton"].filter((k) => layersRef.current[k]).length;
  const anyLoaded = layerCount > 0;
  // 필수 두 레이어가 모두 "없음"으로 확정된 경우에만 안내(그 전엔 로딩 중)
  const bothMissing = present.muscle === false && present.skeleton === false;
  // 벗기기 모드에서 커서가 올라간 근육 이름(peelHoverTick으로 갱신)
  const peelHoverName = peelHoverRef.current
    ? (matchMuscle(peelHoverRef.current.name)?.ko || null) : null;
  void peelHoverTick;

  return (
    <div className={"wrap" + (sunOn ? " sun-on" : "") + (focus ? " has-focus" : "")} style={{ cursor: panHeld ? "grab" : hovering ? (peelMode ? "crosshair" : "pointer") : "default" }}>
      <Canvas camera={{ position: [0, 0, 4], fov: 38, near: 0.01, far: 5000 }}
        dpr={[1, 1.5]} /* 고해상도 폰에서 픽셀을 과하게 그리지 않게 */
        gl={{ alpha: true, antialias: true, powerPreference: "high-performance" }}
        onCreated={({ gl }) => { gl.toneMapping = THREE.ACESFilmicToneMapping; gl.toneMappingExposure = 0.98; }}
        onPointerMissed={() => setSelected(null)}>
        <hemisphereLight args={["#d6e0e8", "#1c1310", 0.42]} />
        <directionalLight position={[5, 8, 6]} intensity={1.15} color="#fff1e0" />  {/* 따뜻한 키 */}
        <directionalLight position={[-6, 2, -5]} intensity={0.5} color="#9fc4e8" />  {/* 차가운 필 */}
        <directionalLight position={[0, 4, -8]} intensity={0.7} color="#ffcdb0" />   {/* 뒤 림라이트로 근육 윤곽 */}
        <Environment resolution={64}>
          <Lightformer intensity={1.4} position={[0, 2, 4]} scale={[8, 8, 1]} color="#fff2e6" />
          <Lightformer intensity={0.7} position={[-4, 0, 2]} scale={[3, 6, 1]} color="#b6cee6" />
          <Lightformer intensity={0.7} position={[4, 1, -3]} scale={[4, 5, 1]} color="#ffd2ba" />
        </Environment>
        <Suspense fallback={null}>
          <Scene register={register} onPick={onPick} onHover={onHover} present={markAbsent}
            fitKey={coreLoaded} layers={loadLayers} homeRef={homeRef} />
        </Suspense>
        <Tween layersRef={layersRef} />
        <Pulse layersRef={layersRef} />
        <AnatomyPoser layersRef={layersRef} active={sunOn} pose={SUN_POSES[sunStep].pose}
          roles={focus?.kind === "sun" ? focus.role : null}
          ready={ready} onState={setPoseState} />
        <OrbitControls ref={controlsRef} makeDefault enableDamping dampingFactor={0.08} />
        <CameraDirector apiRef={camApi} onUserMove={markViewMoved} />
      </Canvas>

      {panHeld && <div className="pan-hint">✥ 이동 모드 — 드래그로 위치 이동</div>}
      {peelMode && !panHeld && (
        <div className="pan-hint peel-hint">
          {peelHoverName
            ? <>🔪 <b>{peelHoverName}</b> — 클릭하면 벗겨냅니다</>
            : <>🔪 근육에 올리면 이름·미리보기 · 클릭하면 벗기기</>}
        </div>
      )}
      {lastPeel && (
        <div className="peel-toast">
          <span>🔪 <b>{lastPeel.ko}</b> 벗김</span>
          <button onClick={undoPeel}>되돌리기</button>
        </div>
      )}

      <div className="masthead">
        <span className="plate">Atlas of Movement</span>
        <h1>요가 해부학 레이어 뷰어</h1>
      </div>

      <MuscleSearch muscles={MUSCLES} onSelect={pickFromList} />

      <FeedbackButton onOpen={() => setFeedbackOpen(true)} />
      {feedbackAdmin && <FeedbackAdmin onClose={() => setFeedbackAdmin(false)} />}
      {feedbackOpen && (
        <FeedbackDialog onClose={() => setFeedbackOpen(false)}
          context={sunOn ? `수리야나마스카라 A · ${SUN_POSES[sunStep].ko}` : selected?.ko || ""} />
      )}

      {viewMoved && (
        <button className="view-reset" onClick={resetView} title="처음 시점으로 돌아가기">⟲ 처음 시점</button>
      )}

      {focus && (
        <div className={"focus-bar" + (focus.kind === "breath" ? " breath" : focus.kind === "sun" ? " sun" : "") + (fbCollapsed ? " collapsed" : "")}>
          <div className="fb-head">
            <span className="fb-kind">
              {focus.kind === "breath" ? "호흡근 모드" : focus.kind === "sun" ? "☀️ 수리야나마스카라 A" : "아사나 동원 근육"}
            </span>
            <strong>{focus.title}</strong>
            {focus.sub && <i>{focus.sub}</i>}
            {focus.kind === "sun" ? (
              <span className="fb-rolecount">
                <b className="c">수축 {focus.contract.length}</b>
                {focus.stretch.length > 0 && <b className="s">신장 {focus.stretch.length}</b>}
              </span>
            ) : <span className="fb-count">{focus.list.length}</span>}
            <span className="fb-btns">
              <button className="fb-fold" onClick={() => setFbCollapsed((v) => !v)}
                aria-expanded={!fbCollapsed}>{fbCollapsed ? "▾ 근육 보기" : "▴ 접기"}</button>
              <button className="fb-x" onClick={clearFocus}
                aria-label={focus.kind === "sun" ? "태양경배 종료" : "강조 해제"}>✕ {focus.kind === "sun" ? "종료" : "해제"}</button>
            </span>
          </div>
          {focus.kind === "sun" ? (
            <div className="fb-muscles fb-roles">
              <span className="fb-legend c">수축</span>
              {focus.contract.map((m) => (
                <button key={m.id} className={"fb-chip c" + (selected?.id === m.id ? " on" : "")}
                  onClick={() => pickFromList(m)}>{m.ko}</button>
              ))}
              {focus.stretch.length > 0 && <span className="fb-legend s">신장</span>}
              {focus.stretch.map((m) => (
                <button key={m.id} className={"fb-chip s" + (selected?.id === m.id ? " on" : "")}
                  onClick={() => pickFromList(m)}>{m.ko}</button>
              ))}
              <button className={"fb-pulse" + (pulseOn ? " on" : "")} onClick={() => setPulseOn((v) => !v)}
                title="수축 근육이 맥박처럼 밝아졌다 어두워지는 효과">✨ 맥박 {pulseOn ? "켬" : "끔"}</button>
            </div>
          ) : (
            <div className="fb-muscles">
              {focus.list.map((m) => (
                <button key={m.id} className={"fb-chip" + (selected?.id === m.id ? " on" : "")}
                  onClick={() => pickFromList(m)}>{m.ko}</button>
              ))}
            </div>
          )}
        </div>
      )}

      {sunOn && (
        <SunPanel step={sunStep} setStep={setSunStep} playing={sunPlaying}
          setPlaying={setSunPlaying} onClose={clearFocus} />
      )}

      {sunOn && poseState === "rigging" && (
        <div className="pan-hint">🦴 근육에 관절 심는 중… (처음 한 번, 몇 초)</div>
      )}
      {sunOn && poseState === "error" && (
        <div className="pan-hint">근육 굽히기 준비에 실패했어요 — 마네킹만 표시합니다</div>
      )}

      {!anyLoaded && !bothMissing && <LoadingOverlay />}
      {bothMissing && <EmptyState present={present} />}

      <div className="console">
        <span className="lab">레이어</span>
        <div className="layers">
          {[["surface", "피부", "#d9a88c", surfaceOn, setSurfaceOn, present.surface !== false],
            ["fascia", "근막", "#cdd2cb", fasciaOn, setFasciaOn, present.muscle !== false],
            ["muscle", "근육", "#c04b3f", muscleOn, setMuscleOn, present.muscle !== false],
            ["skeleton", "뼈", "#ece3cf", boneOn, setBoneOn, present.skeleton !== false]]
            .filter(([, , , , , show]) => show)
            .map(([k, t, c, on, set]) => (
              <button key={k} className={"layer" + (on ? " on" : "")} aria-pressed={on}
                onClick={() => set(!on)} title={`${t} 레이어 ${on ? "숨기기" : "보기"}`}>
                <span className="lr-dot" style={{ background: c }} />
                <span className="lr-name">{t}</span>
                <Eye open={on} />
              </button>
            ))}
        </div>
        <div className="tools">
          <button className={"tool" + (focus?.kind === "breath" ? " on" : "")}
            onClick={toggleBreathing} title="호흡근만 강조 — 횡격막·늑간근·사각근·복부">
            <span className="t-ico">🫁</span><span className="t-name">호흡근</span>
          </button>
          <button className={"tool" + (sunOn ? " on" : "")}
            onClick={toggleSun} title="수리야나마스카라 A — 동작별로 근육이 움직이고 동원 근육 강조">
            <span className="t-ico">☀️</span><span className="t-name">태양경배</span>
          </button>
          <button className={"tool" + (peelMode ? " on peel" : "")}
            onClick={togglePeel} title="켜고 근육을 클릭하면 한 겹씩 벗겨내 아래 근육이 보입니다 (Alt+클릭으로 바로 벗기기)">
            <span className="t-ico">🔪</span><span className="t-name">벗기기</span>
          </button>
          {peelCount > 0 && (
            <>
              <button className="tool restore" onClick={undoPeel} title="마지막으로 벗긴 근육 한 겹 되돌리기">
                <span className="t-ico">↶</span><span className="t-name">한 겹</span>
              </button>
              <button className="tool restore" onClick={restorePeeled} title="벗긴 근육 모두 되돌리기">
                <span className="t-ico">↺</span><span className="t-name">전체 {peelCount}</span>
              </button>
            </>
          )}
        </div>
      </div>

      <footer className="attribution">
        3D 데이터:{" "}
        <a href="https://www.z-anatomy.com/" target="_blank" rel="noreferrer">Z-Anatomy</a>
        {" / "}
        <a href="http://lifesciencedb.jp/bp3d/" target="_blank" rel="noreferrer">BodyParts3D</a>
        {" "}— CC BY-SA 4.0
      </footer>

      {selected && (
        <aside className={"card" + (cardExpanded ? " expanded" : "")} key={selected.id || selected.ko}>
          <button className="card-grip" onClick={() => setCardExpanded((v) => !v)}
            aria-label={cardExpanded ? "카드 접기" : "카드 펼치기"} />
          <button className="x" onClick={() => setSelected(null)} aria-label="닫기">×</button>
          {selected.id ? (
            <>
              <p className="la">{selected.la}</p>
              <h2>{selected.ko}</h2>
              <span className="group">{selected.group}</span>
              <button className="peel-this" onClick={() => peelMuscle(selected)}
                title={`${selected.ko}을(를) 벗겨내 아래 근육을 봅니다`}>
                🔪 이 근육 벗겨서 아래 보기
              </button>
              <div className="sec"><div className="h">기능</div><p>{selected.func}</p></div>
              {(selected.origin || selected.insertion) && (
                <div className="sec">
                  <div className="h">기시 · 정지</div>
                  <div className="oi">
                    {selected.origin && (
                      <div className="oi-row"><span className="oi-tag oi-o">기시</span><span>{selected.origin}</span></div>
                    )}
                    {selected.insertion && (
                      <div className="oi-row"><span className="oi-tag oi-i">정지</span><span>{selected.insertion}</span></div>
                    )}
                  </div>
                </div>
              )}
              {selected.asanas?.length > 0 && (
                <div className="sec">
                  <div className="h">관련 아사나 <em className="hint-tap">탭하면 동원 근육 강조</em></div>
                  <div className="asanas">
                    {selected.asanas.map(([ko, sa]) => (
                      <button className="asana" key={sa} onClick={() => focusAsana(ko, sa)}
                        title={`${ko}에 동원되는 근육 강조`}>{ko}<i>{sa}</i></button>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <p className="la">매핑 데이터 없음</p>
              <h2 style={{ fontSize: 18 }}>{selected.raw}</h2>
              <div className="sec"><p>이 메시 이름에 연결된 한글 정보가 없어요. <code>src/muscles.js</code>의
                해당 근육 <code>matchers</code>에 <b>{selected.raw}</b> 키워드를 추가하면 다음부터 인식됩니다.</p></div>
            </>
          )}
          {editMode && <SuggestBox muscle={selected} />}
        </aside>
      )}

      {editMode && (
        <button className="review-btn" onClick={() => setReviewOpen(true)} title="접수된 수정 제안 보기">
          ✎ 받은 제안
        </button>
      )}
      {editMode && reviewOpen && <SuggestionsPanel onClose={() => setReviewOpen(false)} />}
    </div>
  );
}

// ── 정보 수정 제안 (카드 안) ────────────────────────────────────────────
const FIELDS = [
  ["func", "기능 설명"], ["ko", "한글명"], ["la", "라틴명"],
  ["group", "부위"], ["asanas", "관련 아사나"], ["other", "기타"],
];
function SuggestBox({ muscle }) {
  const [open, setOpen] = useState(false);
  const [field, setField] = useState("func");
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [sent, setSent] = useState(false);
  const [err, setErr] = useState(null);

  // 근육이 바뀌면 폼 초기화
  useEffect(() => { setOpen(false); setText(""); setNote(""); setSent(false); setErr(null); }, [muscle]);

  const submit = async () => {
    if (!text.trim()) return;
    setErr(null);
    try {
      const res = await fetch("/api/suggestions", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          muscleId: muscle.id || null, ko: muscle.ko || muscle.raw || null,
          field, suggestion: text, note,
        }),
      });
      if (!res.ok) throw new Error("서버 응답 " + res.status);
      setSent(true); setText(""); setNote("");
    } catch (e) {
      setErr("전송 실패 — 로컬 DB 서버가 켜져 있나요? (npm run server)");
    }
  };

  if (!open) {
    return (
      <button className="suggest-open" onClick={() => setOpen(true)}>✎ 정보 수정 제안</button>
    );
  }
  return (
    <div className="suggest">
      <div className="h">정보 수정 제안</div>
      {sent ? (
        <div className="suggest-done">
          제안이 접수됐어요. 감사합니다! 🙏
          <button className="suggest-again" onClick={() => setSent(false)}>다른 제안 더 하기</button>
        </div>
      ) : (
        <>
          <label className="suggest-row">
            <span>항목</span>
            <select value={field} onChange={(e) => setField(e.target.value)}>
              {FIELDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          <textarea className="suggest-text" rows={3} placeholder="수정/추가할 내용을 적어주세요"
            value={text} onChange={(e) => setText(e.target.value)} />
          <input className="suggest-note" placeholder="근거·출처 (선택)" value={note}
            onChange={(e) => setNote(e.target.value)} />
          {err && <div className="suggest-err">{err}</div>}
          <div className="suggest-actions">
            <button className="suggest-cancel" onClick={() => setOpen(false)}>취소</button>
            <button className="suggest-send" onClick={submit} disabled={!text.trim()}>제안 보내기</button>
          </div>
        </>
      )}
    </div>
  );
}

// ── 받은 제안 목록 패널 ─────────────────────────────────────────────────
function SuggestionsPanel({ onClose }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState(null);
  const fieldLabel = (f) => (FIELDS.find(([v]) => v === f)?.[1] || f);

  const load = async () => {
    try {
      const res = await fetch("/api/suggestions");
      if (!res.ok) throw new Error();
      setRows(await res.json());
    } catch { setErr("목록을 못 불러왔어요 — 로컬 DB 서버(npm run server)를 확인하세요."); }
  };
  useEffect(() => { load(); }, []);

  const toggleStatus = async (r) => {
    const status = r.status === "resolved" ? "open" : "resolved";
    await fetch(`/api/suggestions/${r.id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    }).catch(() => {});
    load();
  };

  return (
    <div className="review-overlay" onClick={onClose}>
      <div className="review" onClick={(e) => e.stopPropagation()}>
        <div className="review-head">
          <h2>받은 수정 제안 {rows ? `(${rows.length})` : ""}</h2>
          <button className="x" onClick={onClose} aria-label="닫기">×</button>
        </div>
        {err && <p className="review-err">{err}</p>}
        {rows && rows.length === 0 && <p className="review-empty">아직 접수된 제안이 없어요.</p>}
        <ul className="review-list">
          {rows?.map((r) => (
            <li key={r.id} className={r.status === "resolved" ? "done" : ""}>
              <div className="rl-top">
                <b>{r.ko || "(미매핑)"}</b>
                <span className="rl-field">{fieldLabel(r.field)}</span>
                <span className="rl-date">{new Date(r.ts).toLocaleString("ko-KR")}</span>
                <button className="rl-status" onClick={() => toggleStatus(r)}>
                  {r.status === "resolved" ? "✓ 처리됨" : "미처리"}
                </button>
              </div>
              <p className="rl-sug">{r.suggestion}</p>
              {r.note && <p className="rl-note">근거: {r.note}</p>}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// ── 근육 검색 패널 ─────────────────────────────────────────────────────
const MuscleSearch = memo(function MuscleSearch({ muscles, onSelect }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const inputRef = useRef(null);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.key === "/" || e.key === "f") && !e.target.matches("input")) {
        e.preventDefault();
        setOpen(true);
        setTimeout(() => inputRef.current?.focus(), 50);
      }
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const results = useMemo(() => {
    if (!q.trim()) return muscles;
    const lo = q.toLowerCase();
    return muscles.filter((m) =>
      m.ko.includes(lo) || m.la.toLowerCase().includes(lo) ||
      m.group.includes(lo) || m.id.includes(lo)
    );
  }, [q, muscles]);

  if (!open) {
    return (
      <button className="search-trigger" onClick={() => { setOpen(true); setTimeout(() => inputRef.current?.focus(), 50); }}
        title="근육 검색 (단축키: /)">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
          <circle cx="8.5" cy="8.5" r="5.5"/><path d="m14 14 3 3"/>
        </svg>
        근육 검색
        <kbd>/</kbd>
      </button>
    );
  }

  return (
    <div className="search-panel">
      <div className="search-header">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
          <circle cx="8.5" cy="8.5" r="5.5"/><path d="m14 14 3 3"/>
        </svg>
        <input ref={inputRef} className="search-input" type="text" placeholder="한글명·라틴명·부위 검색…"
          value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="search-close" onClick={() => { setOpen(false); setQ(""); }} aria-label="닫기">×</button>
      </div>
      <ul className="search-list">
        {results.map((m) => (
          <li key={m.id}>
            <button className="search-item" onClick={() => { onSelect(m); setOpen(false); setQ(""); }}>
              <span className="si-ko">{m.ko}</span>
              <span className="si-meta">
                <i>{m.la}</i>
                <span className="si-group">{m.group}</span>
              </span>
            </button>
          </li>
        ))}
        {results.length === 0 && <li className="search-empty">일치하는 근육이 없어요</li>}
      </ul>
    </div>
  );
});

function LoadingOverlay() {
  const { progress } = useProgress();
  return (
    <div className="loading">
      <div className="loading-card">
        <div className="spinner" />
        <p>해부 모델 불러오는 중… {Math.round(progress)}%</p>
        <span>근육·골격 약 5.6MB</span>
      </div>
    </div>
  );
}

function EmptyState({ present }) {
  return (
    <div className="empty">
      <div className="empty-card">
        <h2>모델 파일을 넣어주세요</h2>
        <p><code>public/models/</code> 폴더에 아래 파일을 두면 자동으로 로드됩니다.</p>
        <ul>
          <li><b>muscles.glb</b> — 근육 레이어 (필수){present.muscle ? "" : " · 못 찾음"}</li>
          <li><b>skeleton.glb</b> — 골격 레이어 (필수){present.skeleton ? "" : " · 못 찾음"}</li>
          <li><b>surface.glb</b> — 피부 레이어 (선택)</li>
        </ul>
        <p className="hint">Z-Anatomy(.blend)에서 각 시스템을 glb로 export하는 방법은 <code>README.md</code> 참고.</p>
      </div>
    </div>
  );
}
