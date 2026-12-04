"""Deterministic builder for the full-subject bilingual AS Physics (CAIE 9702) bundle.

Merges:
  - backend/data/as_physics_graph.json (266 entities, 665 relations across 11 chapters + 6 BigIdeas)
  - backend/curriculum_packages/electric-fields-demo/1.1.0.json (2 curated field-line skills + authored notes)

Repairs all 22 ontology endpoint mismatches, adds natural Chinese labels (`zh_name`)
for all 268 nodes, adds formula applicability conditions (`conditions`), and performs
deep pedagogical curation on the 3 flagship areas (Mechanics & Conservation, Waves &
Superposition, Electricity & Electric Fields) with explicit `note` annotations on
CONTRASTED_WITH, EQUIVALENT_ROUTE, and TESTED_TOGETHER edges.

Validates strictly via curriculum.validation.validate_bundle before writing
backend/curriculum_packages/as-physics/2.0.0.json.
"""
from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path
import sys

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from curriculum.contracts import Bundle, Node, Relation, Review, Source
from curriculum.validation import ONTOLOGY, digest, reference, relation_id, text_hash, validate_bundle


# ---------------------------------------------------------------------------
# Complete Chinese labels for all 268 nodes (11 Topics + 6 BigIdeas + 251 items)
# ---------------------------------------------------------------------------
ZH_NAMES: dict[str, str] = {
    # 11 Topics
    'topic-ch01': '物理量与单位',
    'topic-ch02': '运动学',
    'topic-ch03': '动力学',
    'topic-ch04': '力、密度与压强',
    'topic-ch05': '功、能量与功率',
    'topic-ch06': '固体形变',
    'topic-ch07': '机械波与电磁波',
    'topic-ch08': '波的叠加',
    'topic-ch09': '电学与电场',
    'topic-ch10': '直流电路',
    'topic-ch11': '粒子物理',
    # 6 BigIdeas
    'bigidea-conservation': '守恒律（动量、能量、电荷与粒子数守恒）',
    'bigidea-energy': '能量与能量转化',
    'bigidea-waves': '波动传递能量而不净传递物质',
    'bigidea-modeling': '物理建模与理想化',
    'bigidea-macro-micro': '宏观性质与微观机理的对应',
    'bigidea-measurement': '测量、误差与不确定度',
    # Ch01 Physical Quantities and Units
    'physical-quantity': '物理量',
    'absolute-uncertainty': '绝对不确定度',
    'accuracy': '准确度',
    'combining-uncertainties': '不确定度合成',
    'derived-units': '导出单位',
    'estimation': '物理量数量级估算',
    'fractional-uncertainty': '相对（分数）不确定度',
    'homogeneous-equation': '量纲齐次方程',
    'percentage-uncertainty': '百分不确定度',
    'precision': '精密度',
    'prefixes': '十进制词头（数量级前缀）',
    'pythagoras-theorem': '勾股定理求合矢量',
    'resolution-of-vectors': '矢量正交分解',
    'scalar': '标量',
    'scale-drawing': '比例尺矢量作图法',
    'si-units': '国际单位制（SI 基本单位）',
    'trigonometry-for-vectors': '矢量分解三角公式',
    'vector': '矢量',
    'vector-addition': '矢量合成',
    # Ch02 Kinematics
    'acceleration': '加速度',
    'acceleration-due-to-gravity': '重力加速度',
    'displacement': '位移',
    'distance': '路程',
    'draw-a-tangent': '作曲线切线求瞬时变化率',
    'instantaneous-velocity': '瞬时速度',
    'measure-g-using-light-gates': '用光电门测定重力加速度 g',
    'projectile-motion': '抛体运动',
    'solve-kinematics-problems': '求解运动学综合问题',
    'speed': '速率',
    'suvat-equations': '匀变速直线运动方程（SUVAT）',
    'uniform-acceleration': '匀加速运动',
    'velocity': '速度',
    # Ch03 Dynamics
    'air-resistance': '空气阻力',
    'apply-conservation-of-momentum': '应用动量守恒解题',
    'conservation-of-momentum': '动量守恒定律',
    'conservation-of-momentum-equation': '动量守恒方程',
    'elastic-collision': '弹性碰撞',
    'force-rate-of-change-of-momentum': '力等于动量变化率',
    'inelastic-collision': '非弹性碰撞',
    'mass': '质量',
    'momentum': '动量',
    'newtons-first-law': '牛顿第一定律（惯性定律）',
    'newtons-second-law': '牛顿第二定律（F = ma）',
    'newtons-third-law': '牛顿第三定律（作用力与反作用力）',
    'p-mv': '动量定义式（p = mv）',
    'relative-speed-of-approach-relative-speed-of-separation': '弹性碰撞相对速度关系',
    'resolve-forces': '力的分解',
    'resultant-force': '合力',
    'terminal-velocity': '终极速度（收尾速度）',
    'weight': '重力（物重）',
    'weight-mg': '重力公式（W = mg）',
    # Ch04 Forces, Density and Pressure
    'archimedes-principle': '阿基米德原理',
    'centre-of-gravity': '重心',
    'couple': '力偶',
    'density': '密度',
    'draw-scale-diagram-for-equilibrium': '作闭合矢量三角形解平衡问题',
    'equilibrium': '力学平衡（合力与合力矩为零）',
    'f-g-v': '浮力公式（F = ρgV）',
    'f-mg': '重力大小公式（F = mg）',
    'm-v': '密度公式（ρ = m/V）',
    'moment-f-d': '力矩公式（M = Fd）',
    'moment-of-a-force': '力矩',
    'p-f-a': '压强定义式（p = F/A）',
    'p-g-h': '液体压强差公式（Δp = ρgΔh）',
    'pressure': '压强',
    'pressure-difference-in-fluid': '流体压强差',
    'principle-of-moments': '力矩平衡原理',
    'resolve-forces-into-components': '将力分解为正交分量',
    'torque-of-a-couple': '力偶矩',
    'torque-of-couple-f-d': '力偶矩公式（τ = Fd）',
    'total-pressure': '流体总压强',
    'uniform-gravitational-field': '匀强重力场',
    'upthrust': '浮力',
    # Ch05 Work, Energy and Power
    'efficiency': '机械效率',
    'efficiency-formula': '效率公式',
    'energy': '能量',
    'gravitational-potential-energy': '重力势能',
    'gravitational-potential-energy-formula': '重力势能公式（ΔEp = mgΔh）',
    'kinetic-energy': '动能',
    'kinetic-energy-formula': '动能公式（Ek = ½mv²）',
    'percentage-efficiency-formula': '百分效率公式',
    'power': '功率',
    'power-formula': '功率公式（P = W/t = Fv）',
    'principle-of-conservation-of-energy': '能量守恒定律',
    'work': '功',
    'work-done-formula': '做功公式（W = Fs cosθ）',
    'work-done-on-gas': '气体膨胀做功公式（W = pΔV）',
    # Ch06 Deformation of Solids
    'brittle': '脆性材料',
    'calculate-elastic-strain-energy-from-graph': '由力-伸长图像面积求弹性势能',
    'compressive-deformation': '压缩形变',
    'cross-sectional-area-formula': '圆形横截面积公式',
    'deformation': '形变',
    'elastic-deformation': '弹性形变',
    'elastic-limit': '弹性限度',
    'elastic-strain-energy': '弹性势能（应变能）',
    'elastic-strain-energy-formula': '弹性势能公式（E = ½Fx = ½kx²）',
    'force-from-mass-formula': '质量换算重力公式（F = mg）',
    'hookes-law': '胡克定律',
    'hookes-law-equation': '胡克定律方程（F = kx）',
    'limit-of-proportionality': '比例极限',
    'measure-young-modulus-of-a-metal-wire': '测量金属丝杨氏模量实验',
    'plastic-deformation': '塑性形变',
    'plot-stress-strain-graph': '绘制应力-应变曲线',
    'spring-constant': '劲度系数（弹簧常数）',
    'strain-formula': '应变公式（ε = x/L）',
    'stress-formula': '应力公式（σ = F/A）',
    'tensile-deformation': '拉伸形变',
    'tensile-strain': '拉伸应变',
    'tensile-stress': '拉伸应力',
    'young-modulus': '杨氏模量',
    'young-modulus-formula': '杨氏模量公式（E = FL/(xA)）',
    # Ch07 Waves
    'displacement-distance-graph': '波形图（位移-距离图像）',
    'displacement-time-graph': '振动图（位移-时间图像）',
    'doppler-effect': '多普勒效应',
    'doppler-effect-formula': '多普勒频移公式',
    'electromagnetic-spectrum': '电磁波谱',
    'intensity': '波强（强度）',
    'intensity-amplitude-relation': '波强与振幅平方成正比（I ∝ A²）',
    'intensity-formula': '波强公式（I = P/A）',
    'longitudinal-wave': '纵波',
    'malus-law': '马吕斯定律',
    'malus-law-formula': '马吕斯定律公式（I = I₀cos²θ）',
    'measure-period-from-displacement-time-graph': '从位移-时间图读取周期',
    'measure-wavelength-from-displacement-distance-graph': '从位移-距离图读取波长',
    'polarisation': '偏振',
    'transverse-wave': '横波',
    'use-cro-to-measure-frequency-and-amplitude': '用示波器（CRO）测频率与振幅',
    'wave-equation': '波速方程（v = fλ）',
    # Ch08 Superposition
    'antinode': '波腹',
    'coherent-light-source': '相干光源',
    'constructive-interference': '相长干涉（加强干涉）',
    'derive-diffraction-grating-formula': '推导衍射光栅方程',
    'destructive-interference': '相消干涉（减弱干涉）',
    'diffraction': '衍射',
    'diffraction-grating': '衍射光栅',
    'diffraction-grating-formula': '衍射光栅公式（d sinθ = nλ）',
    'fringe-spacing-formula': '双缝条纹间距公式（λ = ax/D）',
    'fundamental-frequency': '基频',
    'harmonic': '谐波（泛音）',
    'measure-node-spacing': '测量驻波波节间距',
    'node': '波节',
    'order-of-maximum': '衍射级次（极大阶数 n）',
    'stationary-wave': '驻波',
    'superposition': '波的叠加原理',
    'vibrating-string-frequency-formula': '弦振动基频公式',
    'wave-speed-formula': '波速公式（v = fλ）',
    'youngs-double-slit-experiment': '杨氏双缝干涉实验',
    # Ch09 Electricity & Electric Fields
    'ammeter': '电流表',
    'analyse-charged-particle-motion-in-electric-field': '分析带电粒子在匀强电场中的运动',
    'apply-ohms-law': '应用欧姆定律求解',
    'charge': '电荷（正负电荷）',
    'charged-particle-motion-in-electric-field': '带电粒子在电场中的运动',
    'derive-i-a-n-v-q': '推导电流微观公式 I = Anvq',
    'determine-electric-force-direction': '判断电场力方向',
    'determine-force-direction-from-field-lines': '从电场线图判断电荷受力方向',
    'read-electric-field-line-direction': '从电场线图读取局部电场方向',
    'e-f-q': '电场强度公式（E = F/q）',
    'e-v-d': '匀强电场场强公式（E = V/d）',
    'electric-current': '电流',
    'electric-field': '电场',
    'electric-field-lines': '电场线',
    'electric-field-strength': '电场强度',
    'electric-force-on-charge': '电荷在电场中所受电场力',
    'filament-lamp': '白炽灯丝（非线性元件）',
    'i-a-n-v-q': '电流微观表达式（I = Anvq）',
    'i-q-t': '电流定义式（I = Q/t）',
    'interpret-i-v-graphs': '解读 I-V 特性曲线',
    'light-dependent-resistor': '光敏电阻（LDR）',
    'ohmic-conductor': '欧姆导体',
    'ohms-law': '欧姆定律',
    'p-e-t': '电功率与电能公式（P = E/t）',
    'p-i-2r': '焦耳电功率公式（P = I²R）',
    'p-v-2-r': '并联电功率公式（P = V²/R）',
    'p-vi': '电功率定义式（P = VI）',
    'potential-difference': '电势差（电压）',
    'q-it': '电荷量公式（Q = It）',
    'r-v-i': '电阻定义式（R = V/I）',
    'ra-l': '电阻率公式（ρ = RA/L）',
    'resistance': '电阻',
    'resistivity': '电阻率',
    'semiconductor-diode': '半导体二极管',
    'superconductor': '超导体',
    'thermistor': '热敏电阻（NTC）',
    'uniform-electric-field': '匀强电场',
    'v-w-q': '电势差定义式（V = W/Q）',
    'voltmeter': '电压表',
    # Ch10 D.C. Circuits
    'apply-kirchhoffs-laws': '应用基尔霍夫定律分析电路',
    'calculate-total-resistance': '计算串并联总电阻',
    'e-m-f': '电动势（e.m.f.）',
    'emf-formula': '电动势定义式（ε = E/Q）',
    'emf-terminal-lost': '电动势与路端/内压降关系（ε = V + v）',
    'emf-total-resistance-current': '闭合电路欧姆定律（ε = I(R + r)）',
    'galvanometer': '灵敏电流计',
    'internal-resistance': '电源内阻',
    'kirchhoffs-first-law': '基尔霍夫第一定律（节点电流定律）',
    'kirchhoffs-second-law': '基尔霍夫第二定律（回路电压定律）',
    'ldr': '光敏电阻传感器（LDR）',
    'lost-volts': '内电压（损失电压）',
    'lost-volts-formula': '内电压公式（v = Ir）',
    'measure-emf': '测定电源电动势与内阻',
    'null-measurement': '零偏法（电位差计测量）',
    'null-measurement-formula': '零偏法平衡公式',
    'parallel-circuit': '并联电路',
    'parallel-total-resistance': '并联总电阻公式',
    'parallel-total-voltage': '并联支路电压相等规律',
    'perform-null-measurement': '执行零偏法实验测量',
    'potential-divider': '分压电路',
    'potential-divider-formula': '分压比公式',
    'potentiometer': '电位差计（滑动变阻分压器）',
    'series-circuit': '串联电路',
    'series-total-resistance': '串联总电阻公式',
    'series-total-voltage': '串联分压总电压公式',
    'terminal-p-d': '路端电压',
    'terminal-p-d-formula': '路端电压公式（V = IR）',
    'total-resistance-with-internal-resistance': '含内阻回路总电阻（R_T = R + r）',
    'use-potential-divider': '应用分压电路设计传感器输出',
    'variable-potential-divider': '可调分压电路',
    # Ch11 Particle Physics
    'alpha-decay': 'α 衰变',
    'alpha-decay-equation': 'α 衰变核反应方程',
    'antiparticle': '反粒子',
    'baryons': '重子',
    'beta-minus-decay': 'β⁻ 衰变',
    'beta-minus-decay-equation': 'β⁻ 衰变方程',
    'beta-minus-quark-change': 'β⁻ 衰变夸克转变（d → u）',
    'beta-plus-decay': 'β⁺ 衰变',
    'beta-plus-decay-equation': 'β⁺ 衰变方程',
    'beta-plus-quark-change': 'β⁺ 衰变夸克转变（u → d）',
    'calculate-specific-charge': '计算荷质比（比荷）',
    'conservation-of-charge': '电荷守恒定律',
    'conservation-of-lepton-number': '轻子数守恒',
    'conservation-of-nucleons': '核子数（质量数）守恒',
    'determine-quark-composition': '判断强子夸克组成',
    'draw-rutherford-scattering-diagram': '绘制卢瑟福 α 粒子散射示意图',
    'elementary-charge': '元电荷（e）',
    'hadrons': '强子',
    'isotopes': '同位素',
    'leptons': '轻子',
    'mesons': '介子',
    'neutron-composition': '中子夸克组成（udd）',
    'nuclear-notation': '原子核符号表示（ᴬ_Z X）',
    'nucleon-number': '核子数（质量数 A）',
    'nucleus': '原子核',
    'proton-composition': '质子夸克组成（uud）',
    'proton-number': '质子数（原子序数 Z）',
    'quarks': '夸克',
    'radiation': '放射性辐射',
    'rutherford-scattering': '卢瑟福散射实验',
    'specific-charge': '比荷（荷质比）',
    'specific-charge-formula': '比荷公式（q/m）',
    'unified-atomic-mass-unit': '统一原子质量单位（u）',
    'write-nuclear-equations': '配平核衰变方程',
}

TOPIC_DEFINITIONS: dict[str, str] = {
    'topic-ch01': 'SI base and derived units, dimensional homogeneity, scalars/vectors, and experimental uncertainty propagation. 涵盖国际单位制、量纲检验、标量矢量分解与实验不确定度合成。',
    'topic-ch02': 'Motion graphs, uniform acceleration SUVAT equations, free fall and 2D projectile motion. 涵盖位移-速度-加速度关系、运动图像斜率与面积、匀变速方程及抛体运动。',
    'topic-ch03': 'Newton laws of motion, momentum, impulse, elastic/inelastic collisions and air resistance. 涵盖牛顿三定律、动量与冲量、弹性/非弹性碰撞守恒与终端速度。',
    'topic-ch04': 'Equilibrium of forces, moments, couples, density, hydrostatic pressure and Archimedes upthrust. 涵盖力的平衡、力矩与力偶、密度、液体压强差及浮力原理。',
    'topic-ch05': 'Mechanical work, kinetic and gravitational potential energy, conservation of energy, power and efficiency. 涵盖功、动能、重力势能、能量守恒转化、功率与效率。',
    'topic-ch06': 'Tensile/compressive stress and strain, Hooke law, Young modulus, elastic vs plastic deformation and strain energy. 涵盖胡克定律、应力应变、杨氏模量与弹性势能。',
    'topic-ch07': 'Progressive transverse/longitudinal waves, wave equation, CRO measurement, intensity, polarisation and Doppler effect. 涵盖横波与纵波、波形/振动图、示波器测频、偏振与多普勒效应。',
    'topic-ch08': 'Superposition principle, stationary waves, diffraction, Young double-slit interference and diffraction gratings. 涵盖叠加原理、驻波波节波腹、双缝干涉与衍射光栅。',
    'topic-ch09': 'Electric charge, electric fields and field lines, electric force F = qE, current I = Anvq, p.d., resistance, resistivity and I-V curves. 涵盖电场与受力方向、电流微观公式、欧姆定律与电功率。',
    'topic-ch10': 'Kirchhoff circuit laws, series/parallel networks, e.m.f., internal resistance, potential dividers and null measurement. 涵盖基尔霍夫定律、电动势与内阻、分压电路及电位差计测量。',
    'topic-ch11': 'Rutherford scattering, nuclear structure, radioactive decay equations and quark/lepton conservation laws. 涵盖卢瑟福散射、核衰变方程、强子夸克模型与粒子守恒律。',
}

BIGIDEA_DEFINITIONS: dict[str, str] = {
    'bigidea-conservation': 'In closed/isolated physical systems, total momentum, energy, electric charge, nucleon number and lepton number remain constant across interactions and transformations. 守恒律是跨章节破题母视角：动量守恒、能量守恒、基尔霍夫定律（电荷与能量守恒）及核反应守恒本质同源。',
    'bigidea-energy': 'Physical processes transfer energy between kinetic, potential, elastic, electrical and wave forms while total energy is conserved; work and p.d. quantify energy transferred per unit displacement or charge. 能量转化与传递贯穿力学做功、电势差与电功率及波动传能。',
    'bigidea-waves': 'Waves propagate energy and phase patterns through oscillations without net transport of medium matter; superposition produces interference and stationary waves. 波动传递能量而不净搬运介质，叠加产生干涉、衍射与驻波。',
    'bigidea-modeling': 'Physics builds simplified models (uniform fields, point masses, ideal ohmic conductors, frictionless elastic collisions) whose equations hold strictly within stated assumptions. 物理公式皆基于理想化模型，解题必须先核对适用前提。',
    'bigidea-macro-micro': 'Macroscopic observables (current, resistance, pressure, nuclear scattering) emerge from microscopic carrier/particle behaviour (drift velocity, lattice collisions, quark transitions). 宏观物理量由微观粒子行为涌现，如 I=Anvq 与热敏/金属电阻机理。',
    'bigidea-measurement': 'Every physical measurement has finite precision and uncertainty; distinguishing precision from accuracy and propagating uncertainties determines experimental validity. 物理量测量必然伴随不确定度，需区分精密度与准确度并合理估算量级。',
}

# Applicability conditions (`conditions`) for key formulas & laws across flagship chapters
NODE_CONDITIONS: dict[str, str] = {
    'suvat-equations': '仅适用于加速度恒定的匀变速直线运动（含抛体运动分解后的水平/竖直分运动）；变加速运动不可直接套用。',
    'newtons-second-law': '适用于质量恒定且惯性参考系下；F 必须是物体所受合外力（Resultant force），而非单个分力。',
    'conservation-of-momentum': '仅适用于合外力为零的孤立系统（或碰撞瞬间内力远大于外力），且为矢量守恒，必须先规定正方向。',
    'conservation-of-momentum-equation': '仅适用于合外力为零的系统；速度 u、v 均带正负号（方向），不可只代速率。',
    'relative-speed-of-approach-relative-speed-of-separation': '仅适用于一维完全弹性碰撞（总动能守恒）；非弹性碰撞不成立。',
    'p-g-h': '仅适用于密度 ρ 均匀的不可压缩静止流体；给出的是深度差 Δh 引起的压强差，总压强还需叠加表面大气压。',
    'work-done-formula': '仅适用于恒力 F 做功；θ 为力与位移方向的夹角，变力做功需用 F-s 图像面积。',
    'work-done-on-gas': '仅适用于压强 p 恒定（等压）过程；变压强过程需用 p-V 图像下面积。',
    'hookes-law-equation': '仅在比例极限（limit of proportionality）内成立；超出后力与伸长量不再成正比。',
    'elastic-strain-energy-formula': 'E = ½Fx = ½kx² 仅适用于遵守胡克定律的线性弹性区；非线性形变需直接求 F-x 图下面积。',
    'malus-law-formula': '仅适用于线偏振光通过检偏器；非偏振自然光通过第一个偏振片时强度直接减半（I = ½I₀）。',
    'fringe-spacing-formula': '仅适用于狭缝间距 a 远小于屏距 D 且干涉角极小（sinθ ≈ tanθ ≈ θ）的相干双缝实验。',
    'diffraction-grating-formula': 'd 为光栅常数（相邻狭缝中心距，常由 1/N 换算），且 sinθ ≤ 1 决定最高可见级次 n。',
    'doppler-effect-formula': '波源靠近观察者分母取减号（观测频率变高），远离取加号（观测频率变低）。',
    'ohms-law': '仅适用于温度等物理条件恒定的欧姆导体（I-V 图像为过原点直线）；白炽灯丝和二极管不满足。',
    'e-f-q': '普适于任意静电场中某点场强定义；方向规定为正试探电荷受力方向，负电荷受力与 E 反向。',
    'e-v-d': '仅适用于两平行金属板间的匀强电场；d 为沿电场方向的板间距，非匀强场（如点电荷场）不可直接套用。',
    'p-i-2r': '仅适用于纯电阻耗散功率（遵循 V = IR）；电动机等非纯电阻支路的总电功率须用 P = VI。',
    'p-v-2-r': '仅适用于纯电阻元件；并联支路电压 V 相同，比较功率优先用 P = V²/R。',
    'kirchhoffs-first-law': '本质是电荷守恒：流入任一节点的电流之和等于流出之和，适用于任意稳恒电路节点。',
    'kirchhoffs-second-law': '本质是能量守恒：任一闭合回路中电动势代数和等于电势降代数和，绕行前需统一电流与绕行方向。',
    'emf-total-resistance-current': '适用于电源内阻 r 视为恒定的闭合单回路；断路时 I = 0，路端电压等于电动势。',
}

# Explicit distinction axes for all CONTRASTED_WITH pairs (existing 21 + curated additions)
CONTRAST_NOTES: dict[tuple[str, str], str] = {
    ('precision', 'accuracy'): '区分轴：精密度看多次测量的离散程度（随机误差小、读数集中），准确度看测量均值与真实值的接近程度（系统误差小）。',
    ('scalar', 'vector'): '区分轴：标量只有大小（代数加减），矢量同时具有大小和方向（必须用平行四边形/正交分解合成）。',
    ('distance', 'displacement'): '区分轴：路程是实际轨迹总长度（标量、恒非负），位移是初末位置有向线段（矢量、往返可为零）。',
    ('speed', 'velocity'): '区分轴：速率是路程变化率（标量），速度是位移变化率（矢量；匀速圆周运动速率不变但速度在变）。',
    ('elastic-collision', 'inelastic-collision'): '区分轴：两者动量都守恒；弹性碰撞总动能守恒（相对接近速率=相对分离速率），非弹性碰撞有动能转化为内能/形变能。',
    ('pressure-difference-in-fluid', 'total-pressure'): '区分轴：Δp = ρgΔh 只是深度变化引起的液体附加压强，总压强必须加上液面处的大气压 p₀。',
    ('gravitational-potential-energy', 'kinetic-energy'): '区分轴：重力势能取决于高度位置（mgΔh），动能取决于运动速率（½mv²）；自由下落中二者互相转化、总量守恒。',
    ('elastic-deformation', 'plastic-deformation'): '区分轴：撤去外力后能完全恢复原状的是弹性形变，留下永久变形的是塑性形变（以弹性限度为界）。',
    ('brittle', 'plastic-deformation'): '区分轴：脆性材料（如玻璃）在弹性限度后几乎无塑性形变即断裂，延展性材料先经历明显塑性拉伸再断裂。',
    ('transverse-wave', 'longitudinal-wave'): '区分轴：横波质点振动方向垂直于波传播方向（可偏振，如光波/弦波）；纵波振动方向平行于传播方向（疏密波、不可偏振，如声波）。',
    ('displacement-distance-graph', 'displacement-time-graph'): '区分轴：位移-距离图是“某一瞬间整列波的快照”，直接读波长 λ；位移-时间图是“单个质点随时间的轨迹”，直接读周期 T。',
    ('constructive-interference', 'destructive-interference'): '区分轴：相干波程差为 nλ（同相）时振幅相加形成相长干涉，程差为 (n+½)λ（反相）时振幅相消形成相消干涉。',
    ('node', 'antinode'): '区分轴：驻波中波节振幅恒为零、相邻波节间距 λ/2；波腹振幅最大，相邻波节与波腹间距 λ/4。',
    ('ohmic-conductor', 'filament-lamp'): '区分轴：恒温欧姆导体 I-V 曲线为过原点直线（R 恒定）；白炽灯丝随电流增大温度升高、晶格热振动加剧导致 R 增大，曲线向 V 轴弯曲。',
    ('semiconductor-diode', 'filament-lamp'): '区分轴：二极管具有单向导电性与导通阈值电压（正向电阻骤降、反向近似断路），而灯丝双向对称且随温度升温电阻增大。',
    ('thermistor', 'superconductor'): '区分轴：NTC 热敏电阻随温度升高载流子数激增、电阻连续下降；超导体在临界温度以下电阻突降为严格零。',
    ('series-circuit', 'parallel-circuit'): '区分轴：串联各处电流相同、总电压等于各分压之和且总电阻变大；并联各支路电压相同、干路电流等于支路之和且总电阻小于任一支路。',
    ('terminal-p-d', 'lost-volts'): '区分轴：电动势 ε = 路端电压 V（外电路消耗）+ 内电压 v（电源内阻 r 消耗 Ir）；外电阻越小时电流越大，内压降增大而路端电压下降。',
    ('baryons', 'mesons'): '区分轴：同属强子；重子由 3 个夸克（qqq，如质子 uud/中子 udd）组成，介子由 1 个夸克和 1 个反夸克（q q̄）组成。',
    ('hadrons', 'leptons'): '区分轴：强子由夸克构成、参与强核力相互作用；轻子（电子、中微子等）是基本粒子、不受强核力。',
    ('beta-minus-decay', 'beta-plus-decay'): '区分轴：β⁻ 衰变是中子变质子（d→u）放出电子和反中微子（Z+1）；β⁺ 衰变是质子变中子（u→d）放出正电子和中微子（Z-1）。',
    # High-yield curated CONTRASTED_WITH additions
    ('mass', 'weight'): '区分轴：质量是惯性量度（标量、kg、不随位置变化）；重力是引力作用（矢量 W=mg、N、随重力场强 g 变化）。',
    ('e-m-f', 'potential-difference'): '区分轴：电动势是电源把其他形式能转化为电能的每库仑做功（ε=E/Q），电势差是外电路把电能转化为其他能的每库仑做功（V=W/Q）。',
    ('electric-field-strength', 'electric-force-on-charge'): '区分轴：场强 E 是电场本身性质（单位正电荷受力，与试探电荷无关）；电场力 F=qE 依赖试探电荷大小与正负号（负电荷受力与 E 反向）。',
    ('kinetic-energy', 'momentum'): '区分轴：动量 p=mv 是矢量、孤立碰撞必守恒；动能 Ek=½mv² 是标量、非弹性碰撞中不守恒。',
    ('diffraction', 'superposition'): '区分轴：衍射是单列波绕过障碍物/狭缝后的波前扩散；叠加是两列及以上波相遇时位移矢量相加（双缝/光栅同时发生衍射与叠加干涉）。',
    ('transverse-wave', 'stationary-wave'): '区分轴：行进波沿传播方向净传递能量且各质点振幅相同、相位连续变化；驻波不净传递能量、振幅随位置呈波节/波腹分布且同段内同相。',
    ('pressure', 'resultant-force'): '区分轴：力是矢量（改变运动状态，单位 N）；压强是单位面积垂直作用力（标量 p=F/A，单位 Pa）。',
    ('limit-of-proportionality', 'elastic-limit'): '区分轴：比例极限是 F-x 曲线开始偏离直线的点（胡克定律失效）；弹性限度是撤力后开始出现永久塑性形变的点（略高于或接近比例极限）。',
}

# Curated EQUIVALENT_ROUTE edges (same problem class, alternative methods)
CURATED_EQUIVALENT_ROUTES: list[tuple[str, str, str]] = [
    ('suvat-equations', 'principle-of-conservation-of-energy',
     '同题多解：匀加速或重力场无阻力问题中，若题目不求时间 t，用能量守恒（mgΔh = ½mv² - ½mu²）比 SUVAT 更直接且适用于光滑曲轨。'),
    ('conservation-of-momentum-equation', 'relative-speed-of-approach-relative-speed-of-separation',
     '同题多解：一维完全弹性碰撞中，联立「相对接近速率 = 相对分离速率」与动量守恒，等价于联立动能守恒但免去解二次方程。'),
    ('resolution-of-vectors', 'scale-drawing',
     '同题多解：共点力合成与三力平衡既可用正交分解（代数三角法）精确求解，也可用闭合矢量三角形比例作图直观判断。'),
    ('p-vi', 'p-i-2r',
     '同题多解：纯电阻电路中，串联回路各元件电流 I 相同，改用 P = I²R 比较发热功率比 P = VI 更直接。'),
    ('p-vi', 'p-v-2-r',
     '同题多解：纯电阻电路中，并联支路电压 V 相同，改用 P = V²/R 比较功率比 P = VI 更直接。'),
    ('e-f-q', 'e-v-d',
     '同题多解：平行金属板匀强电场中，场强既可由受力定义 E = F/q 求出，也可由板间电压和间距 E = V/d 直接求得，常联立 F/q = V/d。'),
    ('apply-kirchhoffs-laws', 'potential-divider-formula',
     '同题多解：无分支负载的串联分压电路既可用基尔霍夫第二定律逐项算电流再求 V=IR，也可用分压比公式 V_out = V_in·R₂/(R₁+R₂) 一步到位。'),
    ('newtons-second-law', 'force-rate-of-change-of-momentum',
     '同题多解：恒定质量下 F = ma 与 F = Δp/Δt 等价；涉及碰撞冲击力或连续流体/粒子束打击面时优先用 F = Δp/Δt。'),
]

# Curated TESTED_TOGETHER edges across the 3 flagship chapters
CURATED_TESTED_TOGETHER: list[tuple[str, str, str]] = [
    # Mechanics & Conservation
    ('projectile-motion', 'suvat-equations', '高频同考：抛体运动拆分为水平匀速（a=0）与竖直匀变速（a=g）两个独立 SUVAT 分运动。'),
    ('projectile-motion', 'resolution-of-vectors', '高频同考：斜抛初速度须先按三角函数正交分解为水平 v cosθ 和竖直 v sinθ 分量。'),
    ('newtons-second-law', 'suvat-equations', '高频同考：动力学衔接运动学经典两步：先由 F_net = ma 求加速度，再代 SUVAT 求位移/速度。'),
    ('newtons-second-law', 'resolve-forces', '高频同考：斜面或拉力成角问题需先画受力图并正交分解，再沿运动方向列 F_net = ma。'),
    ('conservation-of-momentum', 'elastic-collision', '高频同考：判断碰撞是否弹性，须先用动量守恒求碰后速度，再校验碰前后总动能是否相等。'),
    ('conservation-of-momentum', 'inelastic-collision', '高频同考：完全非弹性碰撞（粘合共速）动量守恒但动能损失最大，常考计算损失动能占比。'),
    ('principle-of-conservation-of-energy', 'kinetic-energy', '高频同考：机械能守恒或含阻力做功问题常联立 ΔEp、ΔEk 与克服阻力做功 W_f。'),
    ('principle-of-conservation-of-energy', 'gravitational-potential-energy', '高频同考：下落/滑轨/单摆题直接对比重力势能减少量与动能增加量。'),
    ('principle-of-conservation-of-energy', 'work', '高频同考：有外力或摩擦力介入时，用功能关系「外力做功 = 机械能变化 + 产热」求解。'),
    ('efficiency', 'power', '高频同考：电机/起重机题常同时给出输入电功率和有用机械功率（Fv 或 mgh/t）求效率。'),
    ('equilibrium', 'principle-of-moments', '高频同考：刚体静止平衡必须同时满足合力为零与对任意支点合力矩为零。'),
    # Waves & Superposition
    ('wave-equation', 'displacement-distance-graph', '高频同考：从波形图直接读波长 λ，结合频率 f 或波速 v 代入 v = fλ。'),
    ('wave-equation', 'displacement-time-graph', '高频同考：从振动图读周期 T 得 f = 1/T，再结合波长代入 v = fλ。'),
    ('use-cro-to-measure-frequency-and-amplitude', 'wave-equation', '高频同考：由示波器时基（ms/cm）算出周期 T 与频率 f，再算波长或声速。'),
    ('transverse-wave', 'polarisation', '高频同考：偏振现象是检验波是否为横波的决定性实验证据（纵波不能偏振）。'),
    ('polarisation', 'malus-law-formula', '高频同考：线偏振光过检偏器求透射光强与振幅变化（联立 I ∝ A² 与 I = I₀cos²θ）。'),
    ('stationary-wave', 'node', '高频同考：驻波两相邻波节间距为 λ/2，常用来反推管长/弦长对应的波长与基频。'),
    ('stationary-wave', 'antinode', '高频同考：开口端近似波腹、闭口端为波节，决定驻波允许的谐波频率序列。'),
    ('youngs-double-slit-experiment', 'fringe-spacing-formula', '高频同考：双缝干涉考变量缩放（改变 a、D 或 λ 对条纹间距 x 的比例影响）。'),
    ('coherent-light-source', 'constructive-interference', '高频同考：形成稳定可见干涉条纹的前提是光源相干（同频且相位差恒定）。'),
    ('diffraction-grating', 'diffraction-grating-formula', '高频同考：光栅常数 d = 1/N 换算与最高可见级次 n_max = floor(d/λ) 计算。'),
    # Electricity & Electric Fields
    ('e-f-q', 'determine-electric-force-direction', '高频同考：先用 E = F/q 确定受力大小，再根据电荷正负号判断 F 与 E 同向或反向。'),
    ('e-v-d', 'uniform-electric-field', '高频同考：平行板间匀强电场由板间电压与间距决定 E = V/d，进而结合 F = qE 求偏转加速度。'),
    ('charged-particle-motion-in-electric-field', 'projectile-motion', '高频同考：带电粒子垂直进入匀强电场做类平抛运动（沿初速匀速、沿电场力方向匀加速）。'),
    ('electric-force-on-charge', 'newtons-second-law', '高频同考：由电场力 F = qE 联立牛顿第二定律 a = qE/m 求电子/质子加速度与偏转位移。'),
    ('kirchhoffs-first-law', 'conservation-of-charge', '高频同考：CAIE 简答题常要求直接指出基尔霍夫第一定律是电荷守恒的体现。'),
    ('kirchhoffs-second-law', 'principle-of-conservation-of-energy', '高频同考：CAIE 简答题常要求直接指出基尔霍夫第二定律是能量守恒的体现。'),
    ('e-m-f', 'internal-resistance', '高频同考：由 V-I 图像纵截距读电动势 ε、斜率绝对值读内阻 r（V = ε - Ir）。'),
    ('potential-divider', 'thermistor', '高频同考：NTC 热敏电阻接入分压电路，温度升高其阻值下降导致其两端分压减小、另一电阻分压增大。'),
    ('potential-divider', 'ldr', '高频同考：光敏电阻接入分压电路，光照增强其阻值下降，常考自动照明/报警阈值分析。'),
    ('i-a-n-v-q', 'electric-current', '高频同考：串联不同截面积导线电流 I 相同，由 I = Anvq 推断漂移速度 v 与截面积 A 成反比。'),
]

# Extra EXEMPLIFIES links so BigIdea positive-transfer bridges stay rich across chapters
EXTRA_EXEMPLIFIES: list[tuple[str, str]] = [
    ('conservation-of-momentum', 'bigidea-conservation'),
    ('conservation-of-momentum-equation', 'bigidea-conservation'),
    ('principle-of-conservation-of-energy', 'bigidea-conservation'),
    ('kirchhoffs-first-law', 'bigidea-conservation'),
    ('kirchhoffs-second-law', 'bigidea-conservation'),
    ('conservation-of-charge', 'bigidea-conservation'),
    ('conservation-of-nucleons', 'bigidea-conservation'),
    ('conservation-of-lepton-number', 'bigidea-conservation'),
    ('work', 'bigidea-energy'),
    ('kinetic-energy', 'bigidea-energy'),
    ('gravitational-potential-energy', 'bigidea-energy'),
    ('elastic-strain-energy', 'bigidea-energy'),
    ('potential-difference', 'bigidea-energy'),
    ('e-m-f', 'bigidea-energy'),
    ('v-w-q', 'bigidea-energy'),
    ('p-vi', 'bigidea-energy'),
    ('intensity', 'bigidea-energy'),
    ('transverse-wave', 'bigidea-waves'),
    ('longitudinal-wave', 'bigidea-waves'),
    ('wave-equation', 'bigidea-waves'),
    ('superposition', 'bigidea-waves'),
    ('stationary-wave', 'bigidea-waves'),
    ('diffraction', 'bigidea-waves'),
    ('youngs-double-slit-experiment', 'bigidea-waves'),
    ('polarisation', 'bigidea-waves'),
    ('doppler-effect', 'bigidea-waves'),
    ('uniform-acceleration', 'bigidea-modeling'),
    ('projectile-motion', 'bigidea-modeling'),
    ('uniform-electric-field', 'bigidea-modeling'),
    ('electric-field-lines', 'bigidea-modeling'),
    ('ohmic-conductor', 'bigidea-modeling'),
    ('hookes-law', 'bigidea-modeling'),
    ('elastic-collision', 'bigidea-modeling'),
    ('i-a-n-v-q', 'bigidea-macro-micro'),
    ('electric-current', 'bigidea-macro-micro'),
    ('resistance', 'bigidea-macro-micro'),
    ('thermistor', 'bigidea-macro-micro'),
    ('pressure', 'bigidea-macro-micro'),
    ('density', 'bigidea-macro-micro'),
    ('rutherford-scattering', 'bigidea-macro-micro'),
    ('quarks', 'bigidea-macro-micro'),
    ('precision', 'bigidea-measurement'),
    ('accuracy', 'bigidea-measurement'),
    ('combining-uncertainties', 'bigidea-measurement'),
    ('use-cro-to-measure-frequency-and-amplitude', 'bigidea-measurement'),
    ('measure-g-using-light-gates', 'bigidea-measurement'),
    ('null-measurement', 'bigidea-measurement'),
    ('estimation', 'bigidea-measurement'),
    ('read-electric-field-line-direction', 'bigidea-modeling'),
    ('determine-force-direction-from-field-lines', 'bigidea-modeling'),
]

# Direct BELONGS_TO fixes for the 9 nodes missing Topic assignment + 2 demo field-line skills
MISSING_TOPIC_MAP: dict[str, str] = {
    'physical-quantity': 'topic-ch01',
    'work-done-formula': 'topic-ch05',
    'work-done-on-gas': 'topic-ch05',
    'efficiency-formula': 'topic-ch05',
    'percentage-efficiency-formula': 'topic-ch05',
    'power-formula': 'topic-ch05',
    'kinetic-energy-formula': 'topic-ch05',
    'gravitational-potential-energy-formula': 'topic-ch05',
    'light-dependent-resistor': 'topic-ch09',
    'read-electric-field-line-direction': 'topic-ch09',
    'determine-force-direction-from-field-lines': 'topic-ch09',
}

CHAPTER_SOURCE_TEXT: dict[str, str] = {
    'topic-ch01': '第 1 章 物理量与单位（Physical Quantities and Units）：涵盖 SI 基本单位（kg, m, s, A, K, mol）与导出单位、方程量纲齐次检验、标量与矢量分解合成，以及精密度/准确度区分与不确定度合成规则（加减合绝对不确定度，乘除合相对/百分不确定度）。',
    'topic-ch02': '第 2 章 运动学（Kinematics）：区分路程与位移、速率与速度；位移-时间图斜率为速度，速度-时间图斜率为加速度、图下面积为位移；匀变速直线运动使用 SUVAT 方程，抛体运动拆分为水平匀速与竖直自由落体。',
    'topic-ch03': '第 3 章 动力学（Dynamics）：牛顿第一定律揭示惯性，第二定律 F=ma 与 F=Δp/Δt 描述合力与动量变化率，第三定律强调作用力与反作用力作用于不同物体；孤立系统满足动量守恒，弹性碰撞兼守总动能且相对接近速率等于相对分离速率。',
    'topic-ch04': '第 4 章 力、密度与压强（Forces, Density and Pressure）：刚体平衡需合力为零且对任意支点合力矩为零；力偶矩 τ=Fd 与支点无关；流体压强差 Δp=ρgΔh，阿基米德浮力 F=ρgV 源于上下表面压强差。',
    'topic-ch05': '第 5 章 功、能量与功率（Work, Energy and Power）：恒力做功 W=Fs cosθ，气体等压做功 W=pΔV；机械能在动能 Ek=½mv² 与重力势能 ΔEp=mgΔh 间转化，能量守恒贯穿力学与电学，功率 P=W/t=Fv，效率 η=有用输出/总输入。',
    'topic-ch06': '第 6 章 固体形变（Deformation of Solids）：比例极限内遵循胡克定律 F=kx，应力 σ=F/A、应变 ε=x/L、杨氏模量 E=σ/ε 为材料固有刚度；弹性势能等于 F-x 图下面积（线性区 ½Fx=½kx²），区分弹性形变、塑性形变与脆性断裂。',
    'topic-ch07': '第 7 章 机械波与电磁波（Waves）：波传递能量而不净搬运介质，波速 v=fλ；横波振动垂直传播方向且可偏振（马吕斯定律 I=I₀cos²θ），纵波振动平行传播方向不可偏振；区分波形图（读 λ）与振动图（读 T），波强 I=P/A ∝ A²，多普勒效应改变观测频率。',
    'topic-ch08': '第 8 章 波的叠加（Superposition）：叠加原理指相遇处合位移为各分波位移矢量和；两列等幅反向相干波叠加形成驻波（波节振幅为零、相邻波节距 λ/2）；相干波程差 nλ 相长、(n+½)λ 相消，双缝条纹间距 λ=ax/D，衍射光栅方程 d sinθ=nλ。',
    'topic-ch09': '第 9 章 电学与电场（Electricity & Electric Fields）：电荷分正负，电场方向按正试探电荷受力约定，E=F/q（匀强平行板 E=V/d），负电荷受力与电场反向；电流微观公式 I=Anvq，电势差 V=W/Q，电阻 R=V/I 与电阻率 ρ=RA/L，电功率 P=VI=I²R=V²/R，区分欧姆导体、灯丝与二极管 I-V 曲线。',
    'topic-ch10': '第 10 章 直流电路（D.C. Circuits）：基尔霍夫第一定律（节点电流守恒，源于电荷守恒）与第二定律（闭合回路电动势和等于压降和，源于能量守恒）；区分电动势 ε 与路端电压 V，含内阻回路 ε=V+Ir=I(R+r)；分压电路联立热敏电阻或光敏电阻实现传感输出。',
    'topic-ch11': '第 11 章 粒子物理（Particle Physics）：卢瑟福 α 散射证明原子核体积小且带正电；核衰变（α、β⁻、β⁺）严格遵守核子数、电荷数与轻子数守恒；强子（重子 qqq、介子 qq̄）由夸克构成受强核力，轻子（电子、中微子等）不受强核力，β⁻ 衰变本质为 d→u，β⁺ 本质为 u→d。',
}


def make_source(sid: str, text: str, kind: str, locator: str, author: str = 'NOME AS Physics Curriculum Team') -> Source:
    return Source(
        id=sid,
        revision='1',
        text=text,
        text_hash=text_hash(text),
        kind=kind,  # type: ignore[arg-type]
        author=author,
        locator=locator,
        verification_urls=[],
    )


def build_bundle() -> Bundle:
    ontology = json.loads(ONTOLOGY.read_text(encoding='utf-8'))
    ont_rules = {r['type']: r for r in ontology['relation_types']}
    raw_graph = json.loads((BACKEND_ROOT / 'data' / 'as_physics_graph.json').read_text(encoding='utf-8'))
    demo_bundle = json.loads((BACKEND_ROOT / 'curriculum_packages' / 'electric-fields-demo' / '1.1.0.json').read_text(encoding='utf-8'))

    # 1. Sources: preserve demo authored sources + add 11 chapter notes + 6 BigIdea notes + curriculum design
    sources_map: dict[str, Source] = {}
    for src in demo_bundle['sources']:
        s = Source.model_validate(src)
        sources_map[s.id] = s

    design_text = (
        'AS-Level Physics (CAIE 9702) 全科知识图谱教学设计（v2.0.0）：'
        '按 11 个教学章节与 6 大物理核心观念（BigIdea）组织 268 个概念、公式与解题技能节点；'
        '显式标注先修依赖（PREREQUISITE_OF）、实操技能（REQUIRES_SKILL）、高频对立辨析（CONTRASTED_WITH）、'
        '跨章大观念映射（EXEMPLIFIES）、高频综合联考（TESTED_TOGETHER）与同题多解路径（EQUIVALENT_ROUTE），'
        '供图谱检索、长期记忆耦合迁移教学与先修前沿诊断使用。图拓扑仅表达课程结构，不直接等同于学生薄弱项。'
    )
    sources_map['as-physics-curriculum-design'] = make_source(
        'as-physics-curriculum-design', design_text, 'teaching_design',
        'NOME AS Physics Full-Subject Curriculum Ontology v2.0.0',
    )

    for tid, text in CHAPTER_SOURCE_TEXT.items():
        sid = f'source-{tid}'
        sources_map[sid] = make_source(sid, text, 'authored_fact_note', f'CAIE 9702 {tid} bilingual summary note')

    for bid, text in BIGIDEA_DEFINITIONS.items():
        sid = f'source-{bid}'
        sources_map[sid] = make_source(sid, text, 'teaching_design', f'AS Physics BigIdea synthesis ({bid})')

    # 2. Gather entity -> Topic mapping (for attaching chapter source_ids)
    raw_entities: dict[str, dict] = {e['id']: e for e in raw_graph['entities']}
    demo_nodes: dict[str, dict] = {n['id']: n for n in demo_bundle['nodes']}

    entity_topic: dict[str, str] = {}
    for rel in raw_graph['relations']:
        if rel['type'] == 'BELONGS_TO' and rel['target'].startswith('topic-'):
            entity_topic[rel['source']] = rel['target']
    entity_topic.update(MISSING_TOPIC_MAP)

    # 3. Build all 268 Nodes
    nodes_map: dict[str, Node] = {}
    for eid, raw in raw_entities.items():
        ntype = raw['type']
        demo_override = demo_nodes.get(eid)
        if ntype == 'Topic':
            definition = TOPIC_DEFINITIONS[eid]
            source_ids = [f'source-{eid}', 'as-physics-curriculum-design']
        elif ntype == 'BigIdea':
            definition = BIGIDEA_DEFINITIONS[eid]
            source_ids = [f'source-{eid}', 'as-physics-curriculum-design']
        else:
            definition = (demo_override['definition'] if demo_override else raw.get('definition') or '').strip()
            if not definition:
                definition = f"{raw['name']} ({ZH_NAMES[eid]})"
            topic_id = entity_topic[eid]
            src_list = [f'source-{topic_id}']
            if demo_override:
                for ds in demo_override['source_ids']:
                    if ds not in src_list:
                        src_list.append(ds)
            source_ids = src_list

        expr = raw.get('expression') or (demo_override.get('expression') if demo_override else None)
        nodes_map[eid] = Node(
            id=eid,
            name=raw['name'],
            type=ntype,
            definition=definition,
            source_ids=source_ids,
            expression=expr,
            zh_name=ZH_NAMES[eid],
            conditions=NODE_CONDITIONS.get(eid),
        )

    # Add the 2 curated electric-field-line skills from electric-fields-demo 1.1.0
    for extra_id in ('read-electric-field-line-direction', 'determine-force-direction-from-field-lines'):
        dn = demo_nodes[extra_id]
        src_list = ['source-topic-ch09']
        for ds in dn['source_ids']:
            if ds not in src_list:
                src_list.append(ds)
        nodes_map[extra_id] = Node(
            id=extra_id,
            name=dn['name'],
            type=dn['type'],
            definition=dn['definition'],
            source_ids=src_list,
            expression=dn.get('expression'),
            zh_name=ZH_NAMES[extra_id],
            conditions=NODE_CONDITIONS.get(extra_id),
        )

    # Sanity check: every node has a zh_name
    assert len(nodes_map) == 268, f'Expected 268 nodes, got {len(nodes_map)}'
    assert all(n.zh_name for n in nodes_map.values()), 'Missing zh_name on some nodes'

    # 4. Build & repair Relations
    # Track canonical (source, type, target) -> Relation
    relations_map: dict[tuple[str, str, str], Relation] = {}

    def add_rel(source: str, rtype: str, target: str, *, basis: str = 'teaching_design',
                source_ids: list[str] | None = None, note: str | None = None) -> None:
        if source == target:
            return
        if source not in nodes_map or target not in nodes_map:
            raise ValueError(f'Unknown endpoint in relation {source} -[{rtype}]-> {target}')
        rule = ont_rules[rtype]
        st, tt = nodes_map[source].type, nodes_map[target].type
        if st not in rule['source_types'] or tt not in rule['target_types']:
            raise ValueError(f'Ontology violation: {source}({st}) -[{rtype}]-> {target}({tt})')
        # For symmetric relations, avoid reverse duplicates
        if rule.get('symmetric') and (target, rtype, source) in relations_map:
            existing = relations_map[(target, rtype, source)]
            if note and not existing.note:
                relations_map[(target, rtype, source)] = existing.model_copy(update={'note': note})
            return
        key = (source, rtype, target)
        if key in relations_map:
            existing = relations_map[key]
            if note and not existing.note:
                relations_map[key] = existing.model_copy(update={'note': note})
            return
        sids = list(source_ids) if source_ids else ['as-physics-curriculum-design']
        if basis == 'teaching_design' and not any(sources_map[s].kind == 'teaching_design' for s in sids):
            sids.append('as-physics-curriculum-design')
        # Add chapter note provenance when endpoints share a chapter
        t_src = entity_topic.get(source) or (source if source.startswith('topic-') else None)
        if t_src and f'source-{t_src}' in sources_map and f'source-{t_src}' not in sids:
            sids.append(f'source-{t_src}')
        relations_map[key] = Relation(
            id=relation_id(source, rtype, target),
            source=source,
            target=target,
            type=rtype,
            basis=basis,  # type: ignore[arg-type]
            source_ids=sids,
            note=note,
        )

    # First import & repair all 665 edges from as_physics_graph.json
    for raw_r in raw_graph['relations']:
        s, t, kind = raw_r['source'], raw_r['target'], raw_r['type']
        st, tt = nodes_map[s].type, nodes_map[t].type
        rule = ont_rules[kind]
        if st in rule['source_types'] and tt in rule['target_types']:
            note = None
            if kind == 'CONTRASTED_WITH':
                note = CONTRAST_NOTES.get((s, t)) or CONTRAST_NOTES.get((t, s))
            add_rel(s, kind, t, note=note)
        else:
            # Explicit semantic repairs for the 22 known ontology violations
            if kind == 'BELONGS_TO' and st == 'Concept' and tt == 'Concept':
                # physical-quantity -> si-units
                add_rel(s, 'PREREQUISITE_OF', t)
            elif kind == 'BELONGS_TO' and st == 'Formula' and tt == 'Concept':
                # e.g. work-done-formula -> work: Concept is prerequisite of Formula + tested together
                add_rel(t, 'PREREQUISITE_OF', s)
                add_rel(s, 'TESTED_TOGETHER', t, note='概念理解与定量公式计算常在同一题中联用。')
            elif kind == 'REQUIRES_SKILL' and st == 'Skill' and tt in ('Skill', 'Formula'):
                # e.g. vector-addition REQUIRES resolution-of-vectors => resolution-of-vectors PREREQUISITE_OF vector-addition
                add_rel(t, 'PREREQUISITE_OF', s)
            elif kind == 'REQUIRES_SKILL' and st == 'Concept' and tt == 'Formula':
                # Ch10 D.C. Circuits Concept -> Formula
                add_rel(s, 'PREREQUISITE_OF', t)
                add_rel(s, 'TESTED_TOGETHER', t, note='电路概念分析常直接结合对应公式列式求解。')
            else:
                raise ValueError(f'Unhandled violation: {s}({st}) -[{kind}]-> {t}({tt})')

    # Ensure all 11 missing-topic / extra demo nodes have BELONGS_TO -> Topic
    for nid, tid in MISSING_TOPIC_MAP.items():
        add_rel(nid, 'BELONGS_TO', tid)

    # Carry over curated non-BELONGS_TO relations from electric-fields-demo 1.1.0
    for dr in demo_bundle['relations']:
        if dr['type'] == 'BELONGS_TO':
            continue
        add_rel(
            dr['source'], dr['type'], dr['target'],
            basis=dr['basis'], source_ids=dr['source_ids'],
        )

    # Add curated CONTRASTED_WITH pairs (including notes on all existing + new pairs)
    for (a, b), note in CONTRAST_NOTES.items():
        add_rel(a, 'CONTRASTED_WITH', b, note=note)

    # Add curated EQUIVALENT_ROUTE edges
    for a, b, note in CURATED_EQUIVALENT_ROUTES:
        add_rel(a, 'EQUIVALENT_ROUTE', b, note=note)

    # Add curated TESTED_TOGETHER edges
    for a, b, note in CURATED_TESTED_TOGETHER:
        add_rel(a, 'TESTED_TOGETHER', b, note=note)

    # Add extra cross-chapter EXEMPLIFIES -> BigIdea bridges
    for nid, bid in EXTRA_EXEMPLIFIES:
        add_rel(nid, 'EXEMPLIFIES', bid, source_ids=[f'source-{bid}', 'as-physics-curriculum-design'])

    # Break any accidental PREREQUISITE_OF cycle deterministically (verify 0 cycles)
    prereq_out: dict[str, list[str]] = defaultdict(list)
    for (s, kind, t) in relations_map:
        if kind == 'PREREQUISITE_OF':
            prereq_out[s].append(t)
    visiting: set[str] = set()
    done: set[str] = set()
    def _check_dag(u: str) -> None:
        if u in visiting:
            raise RuntimeError(f'PREREQUISITE_OF cycle detected involving {u}')
        if u in done:
            return
        visiting.add(u)
        for v in prereq_out[u]:
            _check_dag(v)
        visiting.remove(u)
        done.add(u)
    for nid in sorted(nodes_map):
        _check_dag(nid)

    # 5. Deterministic ordering + explicit Review receipts
    sorted_sources = [sources_map[k] for k in sorted(sources_map)]
    sorted_nodes = [nodes_map[k] for k in sorted(nodes_map)]
    sorted_relations = sorted(relations_map.values(), key=lambda r: r.id)

    reviews: list[Review] = []
    for kind, items in (('source', sorted_sources), ('node', sorted_nodes), ('relation', sorted_relations)):
        for item in items:
            reviews.append(Review(
                kind=kind,  # type: ignore[arg-type]
                item_id=item.id,
                item_hash=digest(item.model_dump()),
                decision='approved',
                reviewer='nome-as-physics-builder-v2',
                reviewer_kind='assistant_technical_review',
                rationale='Validated against CAIE 9702 AS Physics ontology v2.0.0 and DAG/provenance invariants.',
            ))

    bundle = Bundle(
        package_id='as-physics',
        release_version='2.0.0',
        channel='demo',
        ontology_hash=digest(ontology),
        scope_note=(
            'Full AS-Level Physics (CAIE 9702) bilingual knowledge graph (268 nodes across 11 chapters and 6 BigIdeas) '
            'with deep pedagogical curation on Mechanics & Conservation, Waves & Superposition, and Electricity & Electric Fields.'
        ),
        sources=sorted_sources,
        nodes=sorted_nodes,
        relations=sorted_relations,
        reviews=reviews,
    )

    # Strict validation round-trip
    validated = validate_bundle(bundle.model_dump())
    return validated


def main() -> None:
    bundle = build_bundle()
    out_dir = BACKEND_ROOT / 'curriculum_packages' / 'as-physics'
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / '2.0.0.json'
    out_path.write_text(json.dumps(bundle.model_dump(), ensure_ascii=False, indent=2) + '\n', encoding='utf-8')

    # Re-validate from disk JSON bytes
    reloaded = validate_bundle(out_path.read_text(encoding='utf-8'))
    ref = reference(reloaded)
    from collections import Counter
    ntypes = Counter(n.type for n in reloaded.nodes)
    rtypes = Counter(r.type for r in reloaded.relations)
    noted = sum(1 for r in reloaded.relations if r.note)
    conds = sum(1 for n in reloaded.nodes if n.conditions)
    print(f'Wrote {out_path}')
    print(f'Release: {ref.package_id}@{ref.release_version} hash={ref.manifest_hash}')
    print(f'Sources: {len(reloaded.sources)} | Nodes: {len(reloaded.nodes)} {dict(ntypes)} (conditions={conds})')
    print(f'Relations: {len(reloaded.relations)} {dict(rtypes)} (with pedagogical notes={noted})')


if __name__ == '__main__':
    main()
