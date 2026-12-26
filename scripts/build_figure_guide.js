#!/usr/bin/env node
/* 生成「图表专项 · 原理与形成过程」讲解库 content/figure_guide.json
   原则：聚焦地理原理与形成过程，抓起重点；不把出处、图名、方向、图号等元信息当要点。
   用法：node scripts/build_figure_guide.js [--check]
*/
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const IDX = JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'figure_index.json'), 'utf8'));
const CHECK_ONLY = process.argv.includes('--check');

/* 主题：{ id, title, chapter, principle, keys, srcs }
   principle：地理原理与形成过程（简练 2~3 句）
   keys：必须抓住的 2~3 个地理重点（可用同义表述命中）
   srcs：该主题下的全部图片 src */
const TOPICS = [
  /* ── 第二章 · 流水地貌 ── */
  { id: 'flv_valley', title: '河谷的发育与 V 形谷', chapter: '流水地貌',
    principle: '河流上游落差大、流速快，以下切侵蚀为主，谷壁陡立、谷底狭窄，形成 V 形谷。随流程增长，下切减弱、侧蚀增强，河谷逐渐展宽。',
    keys: ['下切侵蚀', 'V形谷', '流速快'],
    srcs: ['/figs/u21/48_22a7f0.jpg', '/figs/u21/52_6523d9.jpg', '/figs/u21/52_1aa23f.jpg', '/figs/u21/q_valley3_abc.png'] },
  { id: 'flv_terrace', title: '河流阶地的形成', chapter: '流水地貌',
    principle: '地壳间歇性抬升（或基准面下降）使河流重新下切，原先的河漫滩被抬升高出洪水位，成为阶地；多次抬升—下切交替，便形成多级阶地。每级阶地反映一次抬升过程，阶地越高形成越早。',
    keys: ['地壳抬升', '下切侵蚀', '河漫滩'],
    srcs: ['/figs/u21/52_2fade3.jpg'] },
  { id: 'flv_floodplain', title: '河漫滩与河谷横剖面', chapter: '流水地貌',
    principle: '中下游河流侧蚀加强、洪水期漫出河床，泥沙在河床两侧沉积，形成枯水位与洪水位之间平坦的河漫滩；枯水期出露、洪水期被淹。',
    keys: ['侧蚀', '流水堆积', '洪水期'],
    srcs: ['/figs/u21/52_678a2b.jpg'] },
  { id: 'flv_fan', title: '冲积扇的形成', chapter: '流水地貌',
    principle: '河流流出山口后地势突然变缓、河道展宽，流速骤减、搬运能力下降，泥沙砾石在山麓堆积成扇形。扇顶颗粒粗、坡度陡，扇缘颗粒细、坡度缓。',
    keys: ['出山口', '流速减慢', '颗粒由粗变细'],
    srcs: ['/figs/u21/52_7bea78.jpg', '/figs/u21/q_fan_plane.png', '/figs/u21/q_fan_delta.png'] },
  { id: 'flv_delta', title: '河口三角洲的形成', chapter: '流水地貌',
    principle: '河流入海（湖）口处地势平缓、加上海水顶托，流速减慢，携带的泥沙大量沉积；干流分汊、沙洲发育，三角洲不断向海推进。',
    keys: ['河口', '流速减慢', '泥沙沉积'],
    srcs: ['/figs/u21/q_delta_plane.png'] },
  { id: 'flv_meander', title: '曲流、凹岸凸岸与牛轭湖', chapter: '流水地貌',
    principle: '弯道水流受离心力作用，凹岸流速快、以侵蚀为主，凸岸流速慢、以堆积为主，使河道越来越弯。弯曲度过大时，洪水冲开狭窄颈部取直，废弃弯道被封闭成牛轭湖。',
    keys: ['凹岸侵蚀', '凸岸堆积', '牛轭湖'],
    srcs: ['/figs/u21/52_547e8e.jpg', '/figs/u21/52_7d9ab5.jpg', '/figs/u21/q_meander_ab.png'] },
  { id: 'flv_pothole', title: '壶穴（涡流磨蚀）', chapter: '流水地貌',
    principle: '河流急流处的砾石在漩涡中不断旋转，对河床岩面进行磨蚀与钻蚀，形成口小肚大的圆形凹坑，即壶穴，属流水侵蚀地貌。',
    keys: ['涡流', '磨蚀', '流水侵蚀'],
    srcs: ['/figs/u21/52_36b3b3.jpg', '/figs/u21/52_600fa6.jpg'] },
  { id: 'flv_distribution', title: '河流地貌的沿程分布', chapter: '流水地貌',
    principle: '从上游到下游，侵蚀与堆积作用随流速变化而有规律更替：上游以下切侵蚀为主（峡谷），山口形成冲积扇，中下游以侧蚀与堆积为主（曲流、河漫滩），河口形成三角洲。',
    keys: ['上游侵蚀', '山口冲积扇', '河口三角洲'],
    srcs: ['/figs/u21/52_285efd.jpg'] },

  /* ── 第二章 · 风成地貌 ── */
  { id: 'wind_dune', title: '沙丘的形态与成因', chapter: '风成地貌',
    principle: '风携带沙粒遇阻或风速降低时堆积成沙丘。迎风坡缓、背风坡陡；新月形沙丘两翼顺着风向延伸。据坡度不对称和两翼指向可判断主导风向。',
    keys: ['迎风坡缓', '背风坡陡', '风力堆积'],
    srcs: ['/figs/u22/49_0a8fb0.jpg', '/figs/u22/49_285efd.jpg', '/figs/u22/49_6523d9.jpg', '/figs/u22/49_92d92e.jpg', '/figs/u22/49_978d8f.jpg'] },
  { id: 'wind_move', title: '沙丘的移动', chapter: '风成地貌',
    principle: '迎风坡沙粒被风搬运越过沙脊，在背风坡堆积，使沙丘整体顺风向缓慢前移；植被覆盖率低、风力强时移动更快，会掩埋农田与道路。',
    keys: ['迎风坡侵蚀', '背风坡堆积', '顺风向移动'],
    srcs: ['/figs/u22/49_edfd55.jpg'] },
  { id: 'wind_erosion', title: '风蚀地貌：风蚀蘑菇与雅丹', chapter: '风成地貌',
    principle: '近地面风沙含沙量大、磨蚀强，上部磨蚀弱，长期差异磨蚀形成上宽下窄的风蚀蘑菇。定向强风沿垂直裂隙吹蚀松软岩层，形成与主导风向平行的垄槽相间雅丹地貌。',
    keys: ['风力侵蚀', '差异磨蚀', '垄槽平行风向'],
    srcs: ['/figs/u22/49_36b3b3.jpg', '/figs/u22/49_bf6c95.jpg', '/figs/u22/49_678a2b.jpg', '/figs/u22/49_b0c62a.jpg'] },
  { id: 'wind_sort', title: '风力搬运的分选作用', chapter: '风成地貌',
    principle: '风力搬运具有分选性：颗粒大、重的先沉积，沿风向由近及远依次形成戈壁、沙漠、黄土，沉积物颗粒由粗变细。',
    keys: ['分选性', '由粗变细', '戈壁—沙漠—黄土'],
    srcs: ['/figs/u22/49_3b867b.jpg'] },
  { id: 'wind_fix', title: '治沙措施：草方格沙障', chapter: '风成地貌',
    principle: '草方格沙障增大地表粗糙度、削减近地面风速，使沙粒沉积并截留水分，利于沙生植物存活，从而固定流沙、阻挡沙丘前移。',
    keys: ['增大摩擦力', '削减风速', '固定流沙'],
    srcs: ['/figs/u22/49_2fade3.jpg', '/figs/u22/49_600fa6.jpg'] },
  { id: 'wind_dist', title: '我国风成地貌的分布', chapter: '风成地貌',
    principle: '风成地貌主要分布在干旱、半干旱的西北内陆；深居内陆、降水少、植被稀疏、多大风，具备沙源与强风条件，塔里木盆地与塔克拉玛干沙漠最为典型。',
    keys: ['干旱少雨', '植被稀疏', '多大风'],
    srcs: ['/figs/u22/49_e9914c.jpg'] },

  /* ── 第二章 · 海岸、冰川、喀斯特地貌 ── */
  { id: 'coast_erosion', title: '基岩海岸的海蚀地貌', chapter: '海岸与冰川地貌',
    principle: '波浪不断冲击、磨蚀基岩海岸，先形成海蚀穴，穴顶崩塌成海蚀崖，崖前留下平坦的海蚀平台；岬角两侧被蚀穿成海蚀拱桥，崩塌后残留海蚀柱。',
    keys: ['海浪侵蚀', '海蚀崖', '海蚀柱'],
    srcs: ['/figs/u23/34_36b3b3.jpg', '/figs/u23/34_600fa6.jpg', '/figs/u23/34_5aac6c.jpg', '/figs/u23/34_678a2b.jpg', '/figs/u23/34_7d9ab5.jpg', '/figs/u23/q_coast_stage.png'] },
  { id: 'coast_deposit', title: '海岸堆积地貌：沙滩与沙坝', chapter: '海岸与冰川地貌',
    principle: '波浪把泥沙搬运到岸边，流速减慢后沉积形成沙滩；沙嘴、沙坝不断延伸可封闭河口或海湾，形成潟湖，如玉带滩把河口与外海隔开。',
    keys: ['海浪堆积', '沙坝', '封闭河口'],
    srcs: ['/figs/u23/34_1a6162.jpg', '/figs/u23/34_6d24c7.jpg'] },
  { id: 'coast_change', title: '海岸变迁与全球变暖', chapter: '海岸与冰川地貌',
    principle: '全球变暖使冰川融化、海水受热膨胀，海平面上升，低平的沙坝岛屿易被淹没、海岸线后退，威胁沿岸居民点（如基瓦利纳）。',
    keys: ['海平面上升', '沙坝低平', '海岸后退'],
    srcs: ['/figs/u23/34_edfd55.jpg'] },
  { id: 'glacier_erosion', title: '冰川侵蚀地貌', chapter: '海岸与冰川地貌',
    principle: '冰川在重力作用下缓慢流动，以刨蚀、拔蚀方式强烈侵蚀地表，形成角峰、冰斗、刃脊和谷底宽平、谷坡陡直的 U 形谷；与流水侵蚀的 V 形谷对比鲜明。',
    keys: ['冰川侵蚀', '角峰冰斗刃脊', 'U形谷'],
    srcs: ['/figs/u23/34_3b867b.jpg', '/figs/u23/34_547e8e.jpg', '/figs/u23/q_glacier_v.png'] },
  { id: 'glacier_deposit', title: '冰川堆积地貌', chapter: '海岸与冰川地貌',
    principle: '冰川消融时，携带的大小混杂、棱角分明、无层理的碎屑直接堆积成冰碛垄；冰水再搬运分选后形成有层理的冰水沉积，二者特征不同。',
    keys: ['冰碛垄', '大小混杂无层理', '冰水沉积'],
    srcs: ['/figs/u23/q_moraine.png'] },
  { id: 'karst', title: '喀斯特地貌：峰林与溶洞', chapter: '海岸与冰川地貌',
    principle: '可溶性石灰岩在含 CO₂ 的水长期溶蚀下，地表形成峰林、洼地，地下形成溶洞；洞顶滴水析出 CaCO₃ 自上而下长成石钟乳，洞底对应向上长成石笋，二者相接成石柱。',
    keys: ['流水溶蚀', '石灰岩', '石钟乳石笋石柱'],
    srcs: ['/figs/u23/50_285efd.jpg', '/figs/u23/q_cave.png'] },

  /* ── 第三章 · 大气垂直分层与受热 ── */
  { id: 'atm_layer', title: '大气的垂直分层', chapter: '大气受热与运动',
    principle: '按温度随高度的变化，大气分为对流层、平流层和高层大气。对流层集中了大部分水汽与杂质，气温随高度降低、对流显著，天气现象复杂；平流层气温随高度升高、以水平运动为主，适合航空飞行。',
    keys: ['对流层气温随高度降低', '平流层适合飞行', '对流层天气复杂'],
    srcs: ['/figs/u31/58_atmlayer_clean.jpg', '/figs/u31/59_31e646.jpg', '/figs/u31/q_lat_thick.png'] },
  { id: 'atm_heat', title: '大气受热过程', chapter: '大气受热与运动',
    principle: '太阳短波辐射大部分穿过大气到达地面，地面增温后放出长波辐射；大气中的水汽、CO₂ 强烈吸收地面长波而增温，并以大气逆辐射把热量返还地面，起到保温作用。',
    keys: ['地面辐射是主要直接热源', '大气逆辐射', '保温作用'],
    srcs: ['/figs/u32/54_285efd.jpg', '/figs/u32/54_6523d9.jpg', '/figs/u32/54_951346.jpg', '/figs/u32/54_f4de35.jpg', '/figs/u32/54_wz_weather_table.png'] },
  { id: 'atm_daily', title: '晴天与多云的气温日较差', chapter: '大气受热与运动',
    principle: '晴天白天大气对太阳辐射削弱少、气温高，夜间大气逆辐射弱、降温快，日较差大；多云白天削弱强、夜间保温强，日较差小。温室大棚正是利用增强大气逆辐射的原理保温。',
    keys: ['晴天日较差大', '多云保温强', '大气逆辐射'],
    srcs: ['/figs/u32/q_daily_range.png', '/figs/u32/54_fba3a1.jpg'] },

  /* ── 第三章 · 热力环流 ── */
  { id: 'heat_sea', title: '海陆风', chapter: '大气受热与运动',
    principle: '海陆热力性质差异使陆地升温快、降温也快。白天陆地热、近地面低压，风由海吹向陆（海风）；夜间陆地冷、近地面高压，风由陆吹向海（陆风）。',
    keys: ['海陆热力性质差异', '白天海风', '夜间陆风'],
    srcs: ['/figs/u33/56_0a8fb0.jpg', '/figs/u33/56_1aa23f.jpg'] },
  { id: 'heat_mountain', title: '山谷风', chapter: '大气受热与运动',
    principle: '白天山坡增温快、空气受热沿坡上升形成谷风；夜间山坡降温快、冷空气沿坡下沉汇入谷底形成山风。热力差异源于山坡与同高度谷地上空的受热不同。',
    keys: ['白天谷风', '夜间山风', '山坡升降温快'],
    srcs: ['/figs/u33/56_8e57a1.jpg', '/figs/u33/56_bf6c95.jpg', '/figs/u33/q_valley_day.png', '/figs/u33/q_valley_night.png'] },
  { id: 'heat_island', title: '城市热岛环流', chapter: '大气受热与运动',
    principle: '城市建筑密集、地面硬化、人为排热多，气温高于郊区，形成"热岛"；市区空气受热上升，近地面气压低于郊区，风由郊区吹向市区，高空由市区流向郊区。',
    keys: ['市区气温高', '市区上升气流', '近地面郊区吹向市区'],
    srcs: ['/figs/u33/56_0c5133.jpg', '/figs/u33/q_hot_island.png'] },
  { id: 'heat_pressure', title: '等压面弯曲与气压高低', chapter: '大气受热与运动',
    principle: '同一高度上，气温高处空气膨胀上升，近地面形成低压、等压下凹，高空形成高压、等压上凸；气压随高度升高而降低，等压线越密水平气压梯度力越大、风力越强。',
    keys: ['高温处近地面低压', '等压面下凹上凸', '等压线密风力大'],
    srcs: ['/figs/u33/56_b0c62a.jpg', '/figs/u33/q_isobar_ab.png', '/figs/u33/q_isobar_map.png', '/figs/u33/q_pressure_abc.png'] },

  /* ── 第四章 · 水循环 ── */
  { id: 'water_cycle', title: '水循环及其类型', chapter: '水循环',
    principle: '水在太阳辐射和重力作用下，经蒸发（蒸腾）、水汽输送、降水、地表径流、下渗、地下径流等环节循环。分海陆间循环（使陆地水不断补充）、海上内循环和陆地内循环。',
    keys: ['蒸发降水径流', '海陆间循环', '更新陆地淡水'],
    srcs: ['/figs/u41/37_22a7f0.jpg', '/figs/u41/41_0a8fb0.jpg'] },
  { id: 'water_urban', title: '城市化、内涝与水循环', chapter: '水循环',
    principle: '城市地面硬化使下渗减少、地表径流增大且汇流加快，遇强降水（如台风）易积水内涝；增加绿地、透水铺装可促进下渗、削减洪峰。',
    keys: ['下渗减少', '地表径流增大', '内涝'],
    srcs: ['/figs/u41/37_678a2b.jpg', '/figs/u41/37_b7dfd7.jpg', '/figs/u41/42_8e57a1.jpg', '/figs/u41/q_urban_hydro.png'] },
  { id: 'water_regime', title: '河流补给与水库调节', chapter: '水循环',
    principle: '河流流量随补给类型（雨水、冰雪融水、地下水等）季节变化；水库在丰水期蓄水、枯水期放水，削峰补枯，使下游流量过程线趋于平缓。',
    keys: ['补给决定流量变化', '削峰补枯', '流量趋稳'],
    srcs: ['/figs/u41/q_river_regime.png', '/figs/u41/q_reservoir.png'] },

  /* ── 第四章 · 海水性质 ── */
  { id: 'sea_vertical', title: '海水温度与盐度的垂直变化', chapter: '海水性质',
    principle: '表层海水受太阳辐射影响，温度随深度迅速下降，深层低温稳定；盐度随深度变化较小，表层受蒸发、降水与径流影响明显，中低纬常出现盐度极大值。',
    keys: ['表层温度高深层低', '盐度表层变化大', '温跃层'],
    srcs: ['/figs/ch4/36_678a2b.jpg', '/figs/u42/39_285efd.jpg', '/figs/u42/39_edfd55.jpg', '/figs/u42/q_sal_depth.png'] },
  { id: 'sea_salinity', title: '海水盐度的分布规律', chapter: '海水性质',
    principle: '表层盐度由副热带海区向南北两侧递减：副热带蒸发强于降水、盐度最高；赤道降水多、高纬蒸发弱且有融冰，盐度较低；近河口受淡水稀释盐度更低。',
    keys: ['副热带最高', '赤道和高纬较低', '河口淡水稀释'],
    srcs: ['/figs/u42/q_sal_lat.png', '/figs/u42/39_3b867b.jpg', '/figs/u42/q_sal_iso.png'] },

  /* ── 第四章 · 海水运动与海洋权益 ── */
  { id: 'sea_current', title: '洋流与等温线弯曲', chapter: '海水运动',
    principle: '洋流是海水沿一定方向的规模化流动，分为风海流、密度流和补偿流。暖流使流经海区等温线向高纬凸出、增温增湿，寒流使等温线向低纬凸出、降温减湿；寒暖流交汇处易形成渔场。',
    keys: ['暖流增温增湿', '寒流降温减湿', '等温线凸向即流向'],
    srcs: ['/figs/u43/38_3b867b.jpg', '/figs/u43/q_atlantic_currents.png', '/figs/u43/q_iso_lowlat.png'] },
  { id: 'sea_rights', title: '领海与专属经济区', chapter: '海水运动',
    principle: '依《联合国海洋法公约》，领海自基线起不超过 12 海里，国家享有主权；专属经济区自基线起不超过 200 海里，沿海国享有勘探、开发等主权权利。',
    keys: ['领海 12 海里', '专属经济区 200 海里', '主权权利'],
    srcs: ['/figs/u43/q_eez.png'] },

  /* ── 第五章 · 植被 ── */
  { id: 'veg_water', title: '植被与水分条件', chapter: '植被与土壤',
    principle: '植被类型受水热条件制约：降水由东南沿海向西北内陆递减，森林—草原—荒漠依次更替；山地随海拔升高水热变化，形成垂直带谱。',
    keys: ['水分主导分布', '森林草原荒漠更替', '垂直带谱'],
    srcs: ['/figs/u51/46_22a7f0.jpg', '/figs/u51/46_31e646.jpg', '/figs/u51/q_vertical_belts.png'] },
  { id: 'veg_adapt', title: '植被对环境的适应', chapter: '植被与土壤',
    principle: '植被形态是对环境的适应：热带雨林高温多雨，板状根支撑高大树干、常绿阔叶；干旱区红柳等灌木根系发达、叶小以减少蒸腾；山地随海拔升高植被由阔叶林过渡到针叶林、草甸。',
    keys: ['板状根', '根系发达叶小', '适应当地水热'],
    srcs: ['/figs/u51/q_rainforest.png', '/figs/u51/46_6d24c7.jpg', '/figs/u51/46_285efd.jpg'] },

  /* ── 第五章 · 土壤 ── */
  { id: 'soil_black', title: '黑土的形成与分布', chapter: '植被与土壤',
    principle: '我国东北温带草原—森林草原区，夏季温暖湿润、草类生长茂盛，冬季寒冷漫长使有机质分解慢，枯枝落叶与根系大量积累，形成有机质丰富、颜色漆黑的肥沃黑土。',
    keys: ['有机质积累多', '冬季寒冷分解慢', '地势平坦'],
    srcs: ['/figs/u52/44_b0c62a.jpg'] },
  { id: 'soil_profile', title: '自然土壤剖面', chapter: '植被与土壤',
    principle: '自然土壤自上而下一般分为有机层、腐殖质层、淋溶层、淀积层、母质层和母岩层；降水下渗带走上层黏粒与可溶性物质为淋溶，在下层沉淀为淀积。',
    keys: ['有机层腐殖质层', '淋溶层', '淀积层'],
    srcs: ['/figs/u52/45_31e646.jpg'] },
  { id: 'soil_factor', title: '土壤形成的影响因素', chapter: '植被与土壤',
    principle: '土壤是气候、生物、母质、地形、时间共同作用的产物：生物是最活跃因素、提供有机质；成土母质决定矿物质与土壤质地；气候控制水热与风化、淋溶强度。',
    keys: ['生物最活跃', '成土母质决定质地', '气候控制水热'],
    srcs: ['/figs/u52/45_6523d9.jpg'] },
];

/* ── 校验：95 张图全覆盖、无重复、无遗漏、keys 不含出处/方向元信息 ── */
const META_BAD = /湘教版|必修一|W—E|W-E|图\s*[12]|教材|自绘|方向|位置示意|平面图|航拍|照片|景观图/;
const allSrcs = IDX.items.map((x) => x.src);
const used = [];
TOPICS.forEach((t) => {
  t.srcs.forEach((s) => used.push(s));
  if (!t.principle || t.principle.length < 30) throw new Error(`${t.id}: 原理过短`);
  if (!Array.isArray(t.keys) || t.keys.length < 2 || t.keys.length > 4) throw new Error(`${t.id}: keys 数量应为 2~4`);
  t.keys.forEach((k) => { if (META_BAD.test(k)) throw new Error(`${t.id}: key 含元信息「${k}」`); });
});
const dup = used.filter((s, i) => used.indexOf(s) !== i);
const missing = allSrcs.filter((s) => used.indexOf(s) < 0);
const extra = used.filter((s) => allSrcs.indexOf(s) < 0);
if (dup.length) throw new Error('重复 src: ' + dup.join(','));
if (missing.length) throw new Error('未覆盖 src(' + missing.length + '): ' + missing.join(','));
if (extra.length) throw new Error('不存在的 src: ' + extra.join(','));
console.log(`[check] ${TOPICS.length} 个主题 / ${used.length} 张图全覆盖 / 无重复 / keys 无出处元信息`);

if (!CHECK_ONLY) {
  const guide = { version: 2, principle: '看一张图，掌握一个地理原理，抓住 2~3 个重点', topics: TOPICS };
  fs.writeFileSync(path.join(ROOT, 'content', 'figure_guide.json'), JSON.stringify(guide, null, 2) + '\n', 'utf8');
  console.log('[done] content/figure_guide.json 已生成');
}
