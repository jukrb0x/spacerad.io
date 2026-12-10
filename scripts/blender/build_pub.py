"""Build and render the Gate 2 pub using Blender 5.x and local assets only.

Use Blender --background --python build_pub.py -- --mode preview.
Add --save-blend PATH to keep the packed scene in its closed-door overview pose.
"""

import argparse
from dataclasses import dataclass
from functools import cache
from math import cos, exp, isclose, pi, radians, sin, tau
from pathlib import Path
from random import Random
import sys

import bpy
from mathutils import Euler, Vector


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
TEXTURES = HERE / "assets" / "textures"
TEXTURES_V2 = HERE / "assets" / "textures_v2"
BADGES = ROOT / "src" / "assets" / "beer-preview" / "badges"
RENDERS = HERE / "renders"
UP = Vector((0, 0, 1))

BAR_TOP = 1.06
BAR_X = (-2.6, 2.19)
BAR_FRONT = 0.77
APRON_FACE = BAR_FRONT - 0.24
TAP_CENTER = 0.46
TRAY_X = (TAP_CENTER - 0.58, TAP_CENTER + 0.58)
TRAY_Y = (0.26, 0.52)
WALL_FACE = -1.1615
COOLER_X = (-2.24, -0.95)
COOLER_Y = -0.55
COOLER_Z = (1.220, 2.185)
SHELVES = (1.370, 1.705)
STREET_MATERIAL = "Rainy Soho street"


def linear_rgb(hex_color):
    srgb = (int(hex_color[i:i + 2], 16) / 255 for i in (0, 2, 4))
    return tuple(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in srgb)


def rgba(hex_color):
    return (*linear_rgb(hex_color), 1)


def input_value(node, names, value):
    for name in names:
        socket = node.inputs.get(name)
        if socket is not None:
            socket.default_value = value
            return socket
    return None


def surface(name, color, roughness=0.4, metallic=0, ior=1.45,
            transmission=0, emission=0, specular=0.5):
    material = bpy.data.materials.new(name)
    material.diffuse_color = rgba(color)
    if material.node_tree is None:
        material.use_nodes = True
    tree = material.node_tree
    shader = next(node for node in tree.nodes if node.type == "BSDF_PRINCIPLED")
    settings = (
        (("Base Color",), rgba(color)),
        (("Roughness",), roughness),
        (("Metallic",), metallic),
        (("IOR",), ior),
        (("Specular IOR Level", "Specular"), specular),
        (("Coat Weight",), 0),
        (("Transmission Weight", "Transmission"), transmission),
        (("Emission Color", "Emission"), rgba(color)),
        (("Emission Strength",), emission),
    )
    for names, value in settings:
        input_value(shader, names, value)
    return material, tree, shader


@cache
def load_image(path, data=False):
    image = bpy.data.images.load(str(path), check_existing=False)
    if data:
        image.colorspace_settings.name = "Non-Color"
    return image


def image_node(tree, image, uv=None):
    node = tree.nodes.new("ShaderNodeTexImage")
    node.label = image.filepath.rsplit("/", 1)[-1]
    node.image = image
    if uv is not None:
        tree.links.new(uv, node.inputs["Vector"])
    return node


def mix_color(tree, mode, factor, first, second):
    node = tree.nodes.new("ShaderNodeMixRGB")
    node.blend_type = mode
    node.inputs[0].default_value = factor
    for socket, value in zip(node.inputs[1:], (first, second)):
        if isinstance(value, tuple):
            socket.default_value = value
        else:
            tree.links.new(value, socket)
    return node


def texture(tree, folder, stem, uv, *, data=True):
    root = TEXTURES_V2 if (TEXTURES_V2 / folder).is_dir() else TEXTURES
    filename = f"{folder}_2K-JPG_{stem}" if folder.startswith(("Metal", "Fingerprints")) else stem
    return image_node(tree, load_image(root / folder / f"{filename}.jpg", data), uv).outputs["Color"]


def connect(tree, value, socket):
    if isinstance(value, (int, float, tuple)):
        socket.default_value = value
    else:
        tree.links.new(value, socket)


def math_node(tree, operation, *values):
    node = tree.nodes.new("ShaderNodeMath")
    node.operation = operation
    for value, socket in zip(values, node.inputs):
        connect(tree, value, socket)
    return node.outputs[0]


def remap(tree, value, source, target, interpolation="LINEAR"):
    node = tree.nodes.new("ShaderNodeMapRange")
    node.clamp = True
    node.interpolation_type = interpolation
    for name, val in zip(("Value", "From Min", "From Max", "To Min", "To Max"),
                         (value, *source, *target)):
        connect(tree, val, node.inputs[name])
    return node.outputs["Result"]


def uv_transform(tree, uv, scale, offset=(0, 0, 0)):
    node = tree.nodes.new("ShaderNodeVectorMath")
    node.operation = "MULTIPLY_ADD"
    for value, socket in zip((uv, scale, offset), node.inputs):
        connect(tree, value, socket)
    return node.outputs[0]


def noise(tree, vector, scale, detail=3, *, roughness=0.5, distortion=0, seed=None):
    node = tree.nodes.new("ShaderNodeTexNoise")
    if seed is not None:
        node.noise_dimensions = "4D"
        connect(tree, seed, node.inputs["W"])
    for name, value in (("Vector", vector), ("Scale", scale), ("Detail", detail),
                        ("Roughness", roughness), ("Distortion", distortion)):
        connect(tree, value, node.inputs[name])
    return node.outputs["Fac"]


def bump_map(tree, height, distance, strength, normal=None):
    node = tree.nodes.new("ShaderNodeBump")
    node.inputs["Distance"].default_value = distance
    node.inputs["Strength"].default_value = strength
    tree.links.new(height, node.inputs["Height"])
    if normal is not None:
        tree.links.new(normal, node.inputs["Normal"])
    return node.outputs["Normal"]


def noise_bump(tree, shader, scale, distance, strength):
    coordinates = tree.nodes.new("ShaderNodeTexCoord")
    height = noise(tree, coordinates.outputs["Object"], scale)
    tree.links.new(bump_map(tree, height, distance, strength), shader.inputs["Normal"])
    return height


def normal_map(tree, color, strength):
    node = tree.nodes.new("ShaderNodeNormalMap")
    node.inputs["Strength"].default_value = strength
    tree.links.new(color, node.inputs["Color"])
    return node.outputs["Normal"]


def wear_roughness(tree, base, object_coords, scratch, *, polished=0.15, dusty=0.70,
                   scratch_peak=0.15):
    hand_noise = noise(tree, object_coords, 3.2, 8, roughness=0.65, distortion=0.3)
    wear = tree.nodes.new("ShaderNodeValToRGB")
    wear.color_ramp.interpolation = "B_SPLINE"
    for stop, position, value in zip(wear.color_ramp.elements, (0.42, 0.58), (polished, dusty)):
        stop.position = position
        stop.color = (value, value, value, 1)
    tree.links.new(hand_noise, wear.inputs[0])
    blended = mix_color(tree, "MIX", 0.24, base, wear.outputs[0]).outputs[0]
    return math_node(tree, "ADD", blended, math_node(tree, "MULTIPLY", scratch, scratch_peak))


def scratch_mask(tree, folder, uv):
    scale = (340, 42, 1) if folder == "Metal007" else (45, 310, 1)
    grain_uv = uv_transform(tree, uv, scale)
    grain = texture(tree, folder, "Roughness", grain_uv)
    limits = (0.158, 0.276) if folder == "Metal007" else (0.472, 0.596)
    return remap(tree, grain, limits, (0, 1))


def fingerprints(tree, uv, scale=(7, 7, 1), offset=(0.17, 0.43, 0)):
    return texture(tree, "Fingerprints009", "Roughness", uv_transform(tree, uv, scale, offset))


def edge_wear(tree, radius, interior):
    geometry = tree.nodes.new("ShaderNodeNewGeometry")
    bevel_node = tree.nodes.new("ShaderNodeBevel")
    bevel_node.samples = 4
    bevel_node.inputs["Radius"].default_value = radius
    dot = tree.nodes.new("ShaderNodeVectorMath")
    dot.operation = "DOT_PRODUCT"
    tree.links.new(geometry.outputs["Normal"], dot.inputs[0])
    tree.links.new(bevel_node.outputs["Normal"], dot.inputs[1])
    return remap(tree, dot.outputs["Value"], (interior, 1), (1, 0))


# Non-color p05 and p95 of the installed roughness images.
WOOD_ROUGHNESS = {
    "oak_wood_planks": (0.345, 0.600),
    "wood_cabinet_worn_long": (0.718, 0.867),
    "wood_floor_worn": (0.451, 0.486),
    "wood_table_worn": (0.651, 0.804),
}


def wood(name, folder, stain, *, rough=(0.33, 0.80), normal=0.32,
         individual=True, rotate=False, wear_edges=False, counter=False):
    material, tree, shader = surface(name, stain, sum(rough) / 2, specular=0.4)
    coords = tree.nodes.new("ShaderNodeTexCoord")
    uv = coords.outputs["UV"]
    if individual:
        material["randomize_wood_parts"] = True
        attr = tree.nodes.new("ShaderNodeAttribute")
        attr.attribute_name = "Finish Seed"
        random = tree.nodes.new("ShaderNodeObjectInfo").outputs["Random"]
        seed = math_node(tree, "FRACT", math_node(tree, "ADD", attr.outputs["Fac"], random))
    if rotate:
        rotation = tree.nodes.new("ShaderNodeVectorRotate")
        rotation.rotation_type = "Z_AXIS"
        rotation.inputs["Angle"].default_value = pi / 2
        tree.links.new(uv, rotation.inputs["Vector"])
        uv = rotation.outputs["Vector"]

    albedo = texture(tree, folder, "Diffuse", uv, data=False)
    color = mix_color(tree, "MULTIPLY", 1, albedo, rgba(stain)).outputs[0]
    if folder == "wood_cabinet_worn_long":
        gamma = tree.nodes.new("ShaderNodeGamma")
        gamma.inputs["Gamma"].default_value = 0.84
        tree.links.new(color, gamma.inputs["Color"])
        color = gamma.outputs[0]
    if counter:
        grain = remap(tree, albedo, (0.057, 0.264), (0.37, 1))
        color = mix_color(tree, "MULTIPLY", 1, color, grain).outputs[0]
    hue = tree.nodes.new("ShaderNodeHueSaturation")
    if individual:
        tree.links.new(remap(tree, seed, (0, 1), (0.485, 0.515)), hue.inputs["Hue"])
        tree.links.new(remap(tree, seed, (0, 1), (0.92, 1.08)), hue.inputs["Value"])
    tree.links.new(color, hue.inputs["Color"])
    color = hue.outputs["Color"]

    base_map = texture(tree, folder, "Rough", uv)
    base = remap(tree, base_map, WOOD_ROUGHNESS[folder], rough, "SMOOTHSTEP")
    scratches = scratch_mask(tree, "Metal007", uv)
    roughness = wear_roughness(tree, base, coords.outputs["Object"], scratches,
                               scratch_peak=0.13 if counter else 0.10)
    if wear_edges:
        worn = edge_wear(tree, 0.003, 0.975)
        lighten = mix_color(tree, "MULTIPLY", 1, color, (1.22, 1.25, 1.25, 1)).outputs[0]
        color_mix = mix_color(tree, "MIX", 0, color, lighten)
        tree.links.new(worn, color_mix.inputs[0])
        color = color_mix.outputs[0]
        roughness = math_node(tree, "SUBTRACT", roughness, math_node(tree, "MULTIPLY", worn, 0.10))

    normal_color = texture(tree, folder, "nor_gl", uv)
    grain_normal = normal_map(tree, normal_color, normal)
    if counter:
        position = coords.outputs["Object"]
        seams = plank_seams(tree, position)
        groove = mix_color(tree, "MULTIPLY", 0, color, (0.30, 0.31, 0.32, 1))
        tree.links.new(seams, groove.inputs[0])
        color = groove.outputs[0]
        height = math_node(tree, "SUBTRACT", 1, seams)
        grain_normal = bump_map(tree, height, 0.00065, 0.60, grain_normal)

        ring = coaster_marks(tree, position)
        water = mix_color(tree, "MULTIPLY", 0, color, (0.90, 0.90, 0.90, 1))
        wet_roughness = mix_color(tree, "MIX", 0, roughness, (0.10, 0.10, 0.10, 1))
        for blend in (water, wet_roughness):
            tree.links.new(ring, blend.inputs[0])
        color, roughness = water.outputs[0], wet_roughness.outputs[0]

    tree.links.new(color, shader.inputs["Base Color"])
    tree.links.new(roughness, shader.inputs["Roughness"])
    tree.links.new(grain_normal, shader.inputs["Normal"])
    if counter:
        shader.inputs["Coat Weight"].default_value = 0.39
        shader.inputs["Coat Tint"].default_value = rgba("f7e6c8")
        smudge = fingerprints(tree, coords.outputs["UV"], (9, 9, 1))
        tree.links.new(remap(tree, smudge, (0.005, 0.36), (0.06, 0.30)),
                       shader.inputs["Coat Roughness"])
        tree.links.new(grain_normal, shader.inputs["Coat Normal"])
    return material


def plank_seams(tree, position):
    xyz = tree.nodes.new("ShaderNodeSeparateXYZ")
    tree.links.new(position, xyz.inputs[0])
    long_grain = math_node(tree, "MULTIPLY", xyz.outputs["X"], 9)
    drift = math_node(tree, "MULTIPLY", math_node(tree, "SINE", long_grain), 0.00045)
    y = math_node(tree, "ADD", xyz.outputs["Y"], drift)
    # Six 120 mm courses in the 720 mm slab. The painted joint and V-groove share a mask.
    course = math_node(tree, "PINGPONG", math_node(tree, "SUBTRACT", y, 0.05), 0.06)
    joint = remap(tree, course, (0.00012, 0.00086), (1, 0), "SMOOTHSTEP")
    top = remap(tree, xyz.outputs["Z"], (BAR_TOP - 0.004, BAR_TOP - 0.0005), (0, 1))
    return math_node(tree, "MULTIPLY", joint, top)


def coaster_marks(tree, position):
    marks = []
    for x, y, radius in ((0.05, 0.641, 0.034), (0.101, 0.622, 0.030), (-0.52, 0.468, 0.039)):
        distance = tree.nodes.new("ShaderNodeVectorMath")
        distance.operation = "DISTANCE"
        tree.links.new(position, distance.inputs[0])
        distance.inputs[1].default_value = (x, y, BAR_TOP)
        ring = math_node(tree, "ABSOLUTE", math_node(tree, "SUBTRACT", distance.outputs["Value"], radius))
        marks.append(remap(tree, ring, (0.0003, 0.0021), (1, 0), "SMOOTHSTEP"))
    rings = math_node(tree, "MAXIMUM", marks[0], math_node(tree, "MAXIMUM", *marks[1:]))
    broken = remap(tree, noise(tree, position, 88, 4), (0.30, 0.65), (0, 0.85))
    z = tree.nodes.new("ShaderNodeSeparateXYZ")
    tree.links.new(position, z.inputs[0])
    top = remap(tree, z.outputs["Z"], (BAR_TOP - 0.003, BAR_TOP), (0, 1))
    return math_node(tree, "MULTIPLY", top, math_node(tree, "MULTIPLY", rings, broken))


def brushed_metal(name, folder, color, *, brass=False):
    material, tree, shader = surface(name, color, 0.24 if brass else 0.35, metallic=1)
    shader.inputs["Anisotropic"].default_value = 0.6
    tangent = tree.nodes.new("ShaderNodeTangent")
    tangent.direction_type = "UV_MAP"
    tangent.uv_map = "UVMap"
    tree.links.new(tangent.outputs[0], shader.inputs["Tangent"])
    coords = tree.nodes.new("ShaderNodeTexCoord")
    uv = coords.outputs["UV"]
    metal_uv = uv_transform(tree, uv, (5, 12, 1) if brass else (9, 9, 1))
    map_rough = texture(tree, folder, "Roughness", metal_uv)
    rough_range = (0.20, 0.30) if brass else (0.25, 0.45)
    base = remap(tree, map_rough, (0.106, 0.228) if brass else (0.388, 0.557),
                 rough_range, "SMOOTHSTEP")
    roughness = wear_roughness(tree, base, coords.outputs["Object"], scratch_mask(tree, folder, uv),
                               polished=0.16 if brass else 0.25, dusty=0.32 if brass else 0.45,
                               scratch_peak=0.035 if brass else 0.075)
    normal = normal_map(tree, texture(tree, folder, "NormalGL", metal_uv), 0.16 if brass else 0.23)
    tree.links.new(normal, shader.inputs["Normal"])
    if brass:
        drawn = noise(tree, uv_transform(tree, uv, (1, 55, 1)), 5, 2)
        streaks = remap(tree, drawn, (0.28, 0.72), (-0.065, 0.055))
        roughness = math_node(tree, "ADD", roughness, streaks)
        roughness = math_node(tree, "MINIMUM", math_node(tree, "MAXIMUM", roughness, 0.16), 0.32)
        oxide = tree.nodes.new("ShaderNodeBsdfPrincipled")
        oxide.inputs["Base Color"].default_value = rgba("2b2418")
        oxide.inputs["Roughness"].default_value = 0.70
        oxide.inputs["Coat Weight"].default_value = 0
        tree.links.new(normal, oxide.inputs["Normal"])
        local_ao = tree.nodes.new("ShaderNodeAmbientOcclusion")
        local_ao.only_local = True
        local_ao.samples = 6
        local_ao.inputs["Distance"].default_value = 0.015
        crevice = math_node(tree, "SUBTRACT", 1, local_ao.outputs["AO"])
        flecks = noise(tree, coords.outputs["Object"], 64)
        mask = remap(tree, math_node(tree, "MULTIPLY", crevice, flecks),
                     (0.012, 0.145), (0, 1), "SMOOTHSTEP")
        geometry = tree.nodes.new("ShaderNodeNewGeometry")
        separate = tree.nodes.new("ShaderNodeSeparateXYZ")
        tree.links.new(geometry.outputs["Normal"], separate.inputs[0])
        upper = remap(tree, separate.outputs["Z"], (0.26, 0.92), (1, 0.28))
        polish = math_node(tree, "MULTIPLY", upper,
                           math_node(tree, "SUBTRACT", 1, edge_wear(tree, 0.0016, 0.98)))
        mix_surface(tree, math_node(tree, "MULTIPLY", mask, polish), shader, oxide)
    else:
        roughness = math_node(tree, "MINIMUM", roughness, 0.45)
        spots = fingerprints(tree, uv, (12, 12, 1))
        wet = remap(tree, spots, (0.16, 0.32), (0, 1), "SMOOTHSTEP")
        water_mix = mix_color(tree, "MIX", 0, roughness, (0.10, 0.10, 0.10, 1))
        tree.links.new(wet, water_mix.inputs[0])
        roughness = water_mix.outputs[0]
    tree.links.new(roughness, shader.inputs["Roughness"])
    return material


def mix_surface(tree, amount, first, second):
    output = next(node for node in tree.nodes if node.type == "OUTPUT_MATERIAL")
    mix = tree.nodes.new("ShaderNodeMixShader")
    connect(tree, amount, mix.inputs[0])
    tree.links.new(first.outputs[0], mix.inputs[1])
    tree.links.new(second.outputs[0], mix.inputs[2])
    tree.links.new(mix.outputs[0], output.inputs["Surface"])


def subway_tile():
    material, tree, shader = surface("Hand-glazed emerald metro tile", "112e1d", 0.06)
    coords = tree.nodes.new("ShaderNodeTexCoord")
    attr = tree.nodes.new("ShaderNodeAttribute")
    attr.attribute_name = "Finish Seed"
    seed = attr.outputs["Fac"]
    wave = noise(tree, coords.outputs["Object"], 11, 2,
                 seed=math_node(tree, "MULTIPLY", seed, 73))
    glaze = remap(tree, wave, (0.19, 0.83), (0.04, 0.08))
    geometry = tree.nodes.new("ShaderNodeNewGeometry")
    split = tree.nodes.new("ShaderNodeSeparateXYZ")
    tree.links.new(geometry.outputs["Position"], split.inputs[0])
    dust = remap(tree, split.outputs["Z"], (1.105, 1.155), (0.074, 0), "SMOOTHSTEP")
    tree.links.new(math_node(tree, "ADD", glaze, dust), shader.inputs["Roughness"])

    atlas = normal_map(tree, texture(tree, "long_white_tiles", "nor_gl", coords.outputs["UV"]), 0.12)
    tree.links.new(bump_map(tree, wave, 0.0004, 0.72, atlas), shader.inputs["Normal"])
    edge = mix_color(tree, "MIX", 0, rgba("112e1d"), rgba("071d11"))
    tree.links.new(edge_wear(tree, 0.002, 0.98), edge.inputs[0])
    color = tree.nodes.new("ShaderNodeHueSaturation")
    tree.links.new(remap(tree, seed, (0, 1), (0.88, 1.12)), color.inputs["Value"])
    tree.links.new(edge.outputs[0], color.inputs["Color"])
    tree.links.new(color.outputs[0], shader.inputs["Base Color"])
    return material


def painted_plaster(name, color, *, grime=True):
    material, tree, shader = surface(name, color, 0.86, specular=0.34)
    coords = tree.nodes.new("ShaderNodeTexCoord")
    geometry = tree.nodes.new("ShaderNodeNewGeometry")
    uv = coords.outputs["UV"]
    folder = "painted_plaster_wall"
    diffuse = texture(tree, folder, "Diffuse", uv, data=False)
    pigmented = mix_color(tree, "MULTIPLY", 0.30, rgba(color), diffuse).outputs[0]
    mottling = noise(tree, geometry.outputs["Position"], 1.35, 3)
    hue = tree.nodes.new("ShaderNodeHueSaturation")
    tree.links.new(pigmented, hue.inputs["Color"])
    tree.links.new(remap(tree, mottling, (0.22, 0.78), (0.92, 1.08)), hue.inputs["Value"])
    base = hue.outputs["Color"]
    if grime:
        axis = tree.nodes.new("ShaderNodeSeparateXYZ")
        tree.links.new(geometry.outputs["Position"], axis.inputs[0])
        z = axis.outputs["Z"]
        foot = remap(tree, z, (0.0, 0.22), (0.45, 0), "SMOOTHSTEP")
        above_rail = remap(tree, z, (0.90, 1.15), (0.18, 0), "SMOOTHSTEP")
        smoke = remap(tree, z, (2.18, 2.67), (0, 0.36), "SMOOTHSTEP")
        bands = math_node(tree, "MAXIMUM", foot, math_node(tree, "MAXIMUM", above_rail, smoke))
        ao = tree.nodes.new("ShaderNodeAmbientOcclusion")
        ao.inputs["Distance"].default_value = 0.028
        ao.samples = 4
        corner = remap(tree, ao.outputs["AO"], (0, 1), (0.17, 0))
        stains = mix_color(tree, "MULTIPLY", 0, base, rgba("a78b64"))
        tree.links.new(math_node(tree, "ADD", bands, corner), stains.inputs[0])
        base = stains.outputs[0]
    tree.links.new(base, shader.inputs["Base Color"])
    pores = texture(tree, folder, "Rough", uv)
    tree.links.new(remap(tree, pores, (0.906, 0.933), (0.80, 0.92)), shader.inputs["Roughness"])
    trowel = bump_map(tree, diffuse, 0.00048, 0.54,
                      normal_map(tree, texture(tree, folder, "nor_gl", uv), 0.22))
    tree.links.new(trowel, shader.inputs["Normal"])
    return material


def powder_coat():
    material, tree, shader = surface("Matte charcoal powder-coated steel", "26292a", 0.625,
                                     specular=0.42)
    noise_bump(tree, shader, 300, 0.0002, 0.58)
    coords = tree.nodes.new("ShaderNodeTexCoord")
    wear = noise(tree, coords.outputs["Object"], 4, 4)
    tree.links.new(remap(tree, wear, (0.22, 0.78), (0.55, 0.70)), shader.inputs["Roughness"])
    return material


def clear_glass(name, color="ffffff", roughness=0, *, shadow_color=None, ior=1.5,
                absorption=None, smudged=False, chilled=False):
    material, tree, shader = surface(name, color, roughness, ior=ior, transmission=1)
    output = next(node for node in tree.nodes if node.type == "OUTPUT_MATERIAL")
    if absorption is not None:
        pigment, density = absorption
        volume = tree.nodes.new("ShaderNodeVolumeAbsorption")
        volume.inputs["Color"].default_value = (*pigment, 1)
        volume.inputs["Density"].default_value = density
        tree.links.new(volume.outputs[0], output.inputs["Volume"])
    if smudged or chilled:
        coords = tree.nodes.new("ShaderNodeTexCoord")
    if smudged:
        print_map = fingerprints(tree, coords.outputs["UV"], (5, 5, 1), (0.39, 0.13, 0))
        tree.links.new(remap(tree, print_map, (0.02, 0.36), (0, 0.08)), shader.inputs["Roughness"])
    if chilled:
        local = coords.outputs["Object"]
        drops = tree.nodes.new("ShaderNodeTexVoronoi")
        drops.inputs["Scale"].default_value = 930
        tree.links.new(local, drops.inputs["Vector"])
        beads = remap(tree, drops.outputs["Distance"], (0.04, 0.26), (1, 0), "SMOOTHSTEP")
        fog = remap(tree, noise(tree, local, 21, 3), (0.55, 0.72), (0, 1), "SMOOTHSTEP")
        height = math_node(tree, "MULTIPLY", beads, fog)
        tree.links.new(bump_map(tree, height, 0.00024, 0.46), shader.inputs["Normal"])
        tree.links.new(remap(tree, fog, (0, 1), (roughness, 0.30)), shader.inputs["Roughness"])
    if shadow_color:
        # A straight-through shadow path models an optically thin pane in Cycles.
        transparent = tree.nodes.new("ShaderNodeBsdfTransparent")
        transparent.inputs[0].default_value = rgba(shadow_color)
        rays = tree.nodes.new("ShaderNodeLightPath")
        mix_surface(tree, rays.outputs["Is Shadow Ray"], shader, transparent)
    return material


def paper_finish(tree, shader):
    fibers = noise_bump(tree, shader, 1600, 0.00015, 0.27)
    tree.links.new(remap(tree, fibers, (0.2, 0.8), (0.65, 0.80)), shader.inputs["Roughness"])


def print_material(name, filename, ground, *, crop=None, coverage=(1, 1),
                   face_aspect=1, backlit=False, paper=True):
    """Keep the mesh UVs canonical. Resize or crop only the material's image lookup."""
    material, tree, shader = surface(name, ground, 0.34 if backlit else 0.49,
                                     specular=0.27 if backlit else 0.37)
    image = load_image(BADGES / filename)
    uv = tree.nodes.new("ShaderNodeTexCoord").outputs["UV"]
    mapping = tree.nodes.new("ShaderNodeVectorMath")
    mapping.operation = "MULTIPLY_ADD"
    tree.links.new(uv, mapping.inputs[0])
    if crop:
        left, top, width, height = crop
        mapping.inputs[1].default_value = (width, height, 1)
        mapping.inputs[2].default_value = (left, 1 - top - height, 0)
    else:
        # Fit the original aspect ratio in the printable part of the physical face.
        face_width, face_height = coverage
        ratio = (image.size[0] / image.size[1]) / (face_aspect * face_width / face_height)
        width = min(1, ratio) * face_width
        height = min(1, 1 / ratio) * face_height
        mapping.inputs[1].default_value = (1 / width, 1 / height, 1)
        mapping.inputs[2].default_value = ((1 - 1 / width) / 2, (1 - 1 / height) / 2, 0)
    artwork = image_node(tree, image, mapping.outputs["Vector"])
    artwork.extension = "CLIP"
    composite = mix_color(tree, "MIX", 1, rgba(ground), artwork.outputs["Color"])
    tree.links.new(artwork.outputs["Alpha"], composite.inputs[0])
    color = composite.outputs[0]
    tree.links.new(color, shader.inputs["Base Color"])
    if backlit:
        light = mix_color(tree, "MULTIPLY", 1, color, rgba("fff0d7")).outputs[0]
        emission = input_value(shader, ("Emission Color", "Emission"), rgba("fff0d7"))
        if emission is not None:
            tree.links.new(light, emission)
        input_value(shader, ("Emission Strength",), 0.85)
    elif paper:
        paper_finish(tree, shader)
    return material


def pub_materials():
    material = {
        "oak": wood("Oiled cabinet oak", "wood_cabinet_worn_long", "dacbb8", rotate=True),
        "counter": wood("Worn lacquered oak plank bar top", "oak_wood_planks", "bf9e7c",
                        rough=(0.22, 0.73), normal=0.64, individual=False, wear_edges=True,
                        counter=True),
        "back_counter": wood("Uncoated worn backbar worktop", "wood_table_worn", "e6cfb6",
                             rough=(0.35, 0.76), normal=0.44),
        "panel": wood("Worn oak cabinet panels", "wood_table_worn", "e2d5c5",
                      rough=(0.34, 0.81), rotate=True),
        "handle": wood("Ebonised turned oak", "wood_cabinet_worn_long", "987d66",
                       rough=(0.38, 0.68), normal=0.23, wear_edges=True),
        "wainscot": wood("Bottle-green painted oak", "wood_cabinet_worn_long", "478b68",
                         rough=(0.38, 0.75), normal=0.18, rotate=True),
        "floor": wood("Worn stained plank floor", "wood_floor_worn", "aa9483",
                      rough=(0.35, 0.77), normal=0.52, individual=False),
        "tile": subway_tile(),
        "brass": brushed_metal("Brushed brass with crevice oxide", "Metal007", "e7cc95", brass=True),
        "steel": brushed_metal("Water-spotted brushed stainless steel", "Metal009", "cbd0d2"),
        "cooler": powder_coat(),
        "plaster": painted_plaster("Weathered painted lime plaster", "d9cdb4"),
        "ceiling": painted_plaster("Smoke-aged ceiling plaster", "988779", grime=False),
        "glass": clear_glass("Clear tempered shelf glass", shadow_color="ffffff"),
        "door_glass": clear_glass("Finger-marked cooler door glass", shadow_color="ffffff", smudged=True),
        "drinkware": clear_glass("Polished drinking glass", "fcffff", 0.017,
                                 shadow_color="f7fcfc"),
        "amber": clear_glass("Condensed amber bottle glass", "fffdfa", 0.009, ior=1.52,
                             shadow_color="ffffff", absorption=((0.60, 0.28, 0.06), 64),
                             chilled=True),
        "green": clear_glass("Condensed green bottle glass", "fffefa", 0.007, ior=1.52,
                             shadow_color="ffffff", absorption=((0.25, 0.55, 0.12), 70),
                             chilled=True),
        "spirit_amber": clear_glass("Amber spirit glass", "fffdfa", 0.009, ior=1.52,
                                   shadow_color="ffffff", absorption=((0.60, 0.28, 0.06), 62)),
        "emerald": clear_glass("Emerald spirit glass", "fffefa", 0.008, ior=1.52,
                               shadow_color="ffffff", absorption=((0.12, 0.57, 0.25), 74)),
        "liquid": clear_glass("Amber beer fill", "fffdfa", 0.025, ior=1.34,
                              shadow_color="ffffff", absorption=((0.70, 0.38, 0.13), 22)),
        "spirit": clear_glass("Golden spirit fill", "fffdfa", 0.017, ior=1.35,
                              shadow_color="ffffff", absorption=((0.82, 0.54, 0.12), 22)),
        "aperitif": clear_glass("Red aperitif fill", "fffdfa", 0.026, ior=1.35,
                                shadow_color="ffffff", absorption=((0.74, 0.10, 0.04), 34)),
        "votive": clear_glass("Fluted blown amber glass", "ffdfb4", 0.028, shadow_color="fff0cb"),
    }
    solids = (
        ("grout", "Dark grey recessed mortar", "3e3a33", 0.90, 0),
        ("gasket", "Black neoprene seal", "191a19", 0.67, 0),
        ("void", "Unlit openings", "0e0e0d", 0.82, 0),
        ("silver", "Satin aluminium", "c8c8c2", 0.28, 0.9),
        ("liner", "Charcoal cooler liner", "1a1c1d", 0.45, 0),
        ("crown", "Gold crown caps", "bb9557", 0.32, 0.82),
        ("gold_leaf", "Rubbed antique gold leaf", "b5945a", 0.38, 0.72),
        ("soil", "Dark dry potting soil", "30271f", 0.92, 0),
        ("cord", "Braided brown fabric cord", "402d23", 0.82, 0),
        ("downlight_brass", "Dark patinated brass", "5b4831", 0.40, 0.85),
    )
    for key, name, color, roughness, metal in solids:
        material[key] = surface(name, color, roughness, metal)[0]
    for key, name, color in (
        ("burgundy", "Oxblood label paper", "642a34"),
        ("navy", "Nearly black indigo label paper", "202a31"),
        ("ochre", "Ochre label paper", "bd934e"),
        ("olive", "Aged green label paper", "34453a"),
        ("ivory", "Uncoated ivory label stock", "e2cda0"),
    ):
        mat, tree, shader = surface(name, color, 0.73, specular=0.33)
        paper_finish(tree, shader)
        material[key] = mat

    material["slate"], tree, shader = surface("Chalkboard slate with erased chalk", "252a28", 0.82,
                                              specular=0.22)
    noise_bump(tree, shader, 95, 0.00055, 0.30)
    coords = tree.nodes.new("ShaderNodeTexCoord")
    cloud = noise(tree, uv_transform(tree, coords.outputs["Object"], (0.48, 1, 1.8)), 23, 5)
    haze = remap(tree, cloud, (0.48, 0.75), (0, 0.23), "SMOOTHSTEP")
    erase = mix_color(tree, "MIX", 0, rgba("252a28"), rgba("646458"))
    tree.links.new(haze, erase.inputs[0])
    tree.links.new(erase.outputs[0], shader.inputs["Base Color"])
    tree.links.new(remap(tree, haze, (0, 0.23), (0.79, 0.93)), shader.inputs["Roughness"])

    material["chalk"], tree, shader = surface("Broken off-white chalk strokes", "efeadd", 0.88)
    coords = tree.nodes.new("ShaderNodeTexCoord")
    grain = noise(tree, coords.outputs["Object"], 1450, 3)
    gaps = remap(tree, grain, (0.27, 0.46), (0.9, 0), "SMOOTHSTEP")
    mix_surface(tree, gaps, shader, tree.nodes.new("ShaderNodeBsdfTransparent"))

    mat, tree, shader = surface("Smoked silver antique mirror", "8d7970", 0.115, 0.96)
    mottling = noise_bump(tree, shader, 24, 0.00045, 0.16)
    patina = mix_color(tree, "MIX", 1, rgba("382f28"), rgba("9f9185"))
    tree.links.new(mottling, patina.inputs[0])
    tree.links.new(patina.outputs[0], shader.inputs["Base Color"])
    material["mirror"] = mat
    material["diffuser"] = surface("Warm shelf opal diffuser", "ffc48c", emission=9.5)[0]
    material["cooler_diffuser"] = surface("Cool-white refrigerator LED diffuser", "fff2e2",
                                          emission=9.0)[0]
    return material


# A box is stored as meter-space vertices with a per-face projection. Grain axes
# let rails and stiles share the same materials without stretching their UVs.
BOX_FACES = ((0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4),
             (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7))
BOX_AXES = ((0, 1), (0, 1), (0, 2), (1, 2), (0, 2), (1, 2))


def box_vertices(center, size):
    x, y, z = center
    dx, dy, dz = (value / 2 for value in size)
    return [(x + sx * dx, y + sy * dy, z + sz * dz)
            for sz in (-1, 1) for sx, sy in ((-1, -1), (1, -1), (1, 1), (-1, 1))]


def projected_uv(vertices, axes, repeat, grain=None):
    u, v = axes
    if v == grain:
        u, v = v, u
    return [(p[u] / repeat[0], p[v] / repeat[1]) for p in vertices]


def bevel(obj, width, segments=3, vertex_group=None, *, weighted_normals=True):
    modifier = obj.modifiers.new("Machined or eased edges", "BEVEL")
    modifier.width = width
    modifier.segments = segments
    modifier.limit_method = "VGROUP" if vertex_group else "ANGLE"
    if vertex_group:
        modifier.vertex_group = vertex_group
    modifier.harden_normals = True
    if weighted_normals:
        normals = obj.modifiers.new("Keep broad faces flat", "WEIGHTED_NORMAL")
        normals.keep_sharp = True


class Assembly:
    def __init__(self, scene, name):
        self.collection = bpy.data.collections.new(name)
        scene.collection.children.link(self.collection)
        self.web_geometry = scene.get("web_geometry", False)

    def object(self, name, data, location, parent=None):
        obj = bpy.data.objects.new(name, data)
        self.collection.objects.link(obj)
        obj.parent = parent
        obj.location = location
        return obj

    def empty(self, name, location, parent=None, size=0.025):
        obj = self.object(name, None, location, parent)
        obj.empty_display_type = "PLAIN_AXES"
        obj.empty_display_size = size
        return obj

    def mesh(self, name, vertices, faces, uvs, material, location=(0, 0, 0),
             parent=None, smooth=False):
        data = bpy.data.meshes.new(name)
        data.from_pydata(vertices, [], faces)
        data.update()
        uv = data.uv_layers.new(name="UVMap")
        for polygon, coords in zip(data.polygons, uvs):
            polygon.use_smooth = smooth
            for index, coord in zip(polygon.loop_indices, coords):
                uv.uv[index].vector = coord
        data.materials.append(material)
        return self.object(name, data, location, parent)

    def boxes(self, name, parts, material, edge, *, location=(0, 0, 0), parent=None,
              repeat=(0.85, 0.85), grain=None, segments=3, face_uv=None, tile_rng=None):
        vertices, faces, uvs, seeds = [], [], [], []
        wood = material.get("randomize_wood_parts", False)
        if wood:
            wood_rng = Random(f"{self.collection.name}/{name}/{len(self.collection.objects)}")
        for index, (center, size) in enumerate(parts):
            corners = box_vertices(center, size)
            if tile_rng is not None:
                center = Vector(center)
                tilt = Euler((radians(tile_rng.uniform(-0.4, 0.4)), 0,
                              radians(tile_rng.uniform(-0.4, 0.4)))).to_matrix()
                shift = center + Vector((0, tile_rng.uniform(-0.0005, 0.0005), 0))
                corners = [shift + tilt @ (Vector(vertex) - center) for vertex in corners]
                seeds.append(tile_rng.random())
            if wood:
                seed = wood_rng.random()
                seeds.append(seed)
            for side, (face, axes) in enumerate(zip(BOX_FACES, BOX_AXES)):
                faces.append(tuple(len(vertices) + i for i in face))
                if face_uv is not None and side == 4:
                    uvs.append(face_uv[index])
                elif wood:
                    local = [tuple(corners[i][axis] - center[axis] for axis in range(3)) for i in face]
                    uvs.append([(u + seed * 7, v + seed * 3)
                                for u, v in projected_uv(local, axes, repeat, grain)])
                else:
                    uvs.append(projected_uv([corners[i] for i in face], axes, repeat, grain))
            vertices.extend(corners)
        obj = self.mesh(name, vertices, faces, uvs, material, location, parent, smooth=True)
        if seeds:
            attr = obj.data.attributes.new("Finish Seed", "FLOAT", "FACE")
            attr.data.foreach_set("value", [seed for seed in seeds for _ in BOX_FACES])
        if edge:
            bevel(obj, edge, min(segments, 2) if self.web_geometry else segments)
        return obj

    def box(self, name, center, size, material, edge, *, parent=None,
            repeat=(0.85, 0.85), grain=None, segments=3):
        return self.boxes(name, [((0, 0, 0), size)], material, edge, location=center,
                          parent=parent, repeat=repeat, grain=grain, segments=segments)

    def lathe(self, name, location, profile, material, *, segments=64,
              axis=UP, parent=None, flutes=None, loop_profile=False):
        if self.web_geometry:
            if flutes:
                segments = min(segments, flutes[0] * 3)
            else:
                segments = min(segments, 24)
        data = lathe_mesh(name, tuple(profile), segments, material, flutes, loop_profile)
        obj = self.object(name, data, location, parent)
        obj.rotation_mode = "QUATERNION"
        obj.rotation_quaternion = UP.rotation_difference(Vector(axis).normalized())
        return obj

    def tube(self, name, points, radius, material, *, normal=(0, 1, 0),
             segments=24, location=(0, 0, 0), parent=None):
        if self.web_geometry:
            segments = min(segments, 32 if radius >= 0.03 else 12)
        path = [Vector(point) for point in points]
        normal = Vector(normal)
        vertices, faces, uvs = [], [], []
        lengths = [0]
        for i, point in enumerate(path):
            if i:
                lengths.append(lengths[-1] + (point - path[i - 1]).length)
            tangent = (path[min(i + 1, len(path) - 1)] - path[max(0, i - 1)]).normalized()
            across = (normal - tangent * tangent.dot(normal)).normalized()
            around = tangent.cross(across)
            for side in range(segments):
                theta = tau * side / segments
                vertices.append(point + radius * (cos(theta) * across + sin(theta) * around))
        for i in range(len(path) - 1):
            for side in range(segments):
                a = i * segments + side
                b = i * segments + (side + 1) % segments
                faces.append((a, b, b + segments, a + segments))
                u0, u1 = lengths[i] / 0.44, lengths[i + 1] / 0.44
                v0, v1 = (tau * radius * s / segments / 0.44 for s in (side, side + 1))
                uvs.append(((u0, v0), (u0, v1), (u1, v1), (u1, v0)))
        for end, indices in ((0, range(segments - 1, -1, -1)),
                             (-1, range((len(path) - 1) * segments, len(path) * segments))):
            faces.append(tuple(indices))
            uvs.append([((vertices[i] - path[end]).length / 0.44 * cos(tau * i / segments),
                         (vertices[i] - path[end]).length / 0.44 * sin(tau * i / segments))
                        for i in indices])
        obj = self.mesh(name, vertices, faces, uvs, material, location, parent, smooth=True)
        for face in obj.data.polygons[-2:]:
            face.use_smooth = False
        return obj

    def cylinder(self, name, start, end, radius, material, *, size=0.002,
                 segments=48, parent=None):
        axis = Vector(end) - Vector(start)
        height = axis.length
        edge = min(size, height * 0.24, radius * 0.28)
        profile = ((radius - edge, 0), (radius - edge * 0.29, edge * 0.29),
                   (radius, edge), (radius, height - edge),
                   (radius - edge * 0.29, height - edge * 0.29), (radius - edge, height))
        return self.lathe(name, start, profile, material, axis=axis, segments=segments,
                          parent=parent)

    def area(self, name, location, target, watts, kelvin, width, height, spread=180):
        light = bpy.data.lights.new(name, "AREA")
        light.shape = "RECTANGLE"
        light.size, light.size_y = width, height
        light.energy = watts
        light.use_temperature = True
        light.temperature = kelvin
        light.spread = radians(spread)
        obj = self.object(name, light, location)
        aim(obj, target)
        return obj


@cache
def lathe_mesh(name, profile, segments, material, flutes, loop_profile):
    """Revolve a bottom-to-top profile, then follow its inner wall for open vessels."""
    data = bpy.data.meshes.new(name)
    vertices, faces, uvs = [], [], []
    arclength = [0]
    for i, (radius, z) in enumerate(profile):
        if i:
            previous_radius, previous_z = profile[i - 1]
            arclength.append(arclength[-1] + ((radius - previous_radius) ** 2 +
                                              (z - previous_z) ** 2) ** 0.5)
        for side in range(segments):
            angle = tau * side / segments
            displacement = 0
            if flutes:
                count, depth, kind = flutes
                if kind == "dimple":
                    level = round((z - 0.030) / 0.021)
                    v = abs(z - 0.030 - level * 0.021) / 0.0105
                    u = abs((count * side / segments + 0.5 * (level % 2) + 0.5) % 1 - 0.5) * 2
                    if 0.023 < z < 0.087 and profile[i - 1][1] <= z:
                        displacement = -depth * max(0, 1 - u * u - v * v) ** 2
                else:
                    displacement = depth * cos(count * angle)
            r = radius + displacement
            vertices.append((r * cos(angle), r * sin(angle), z))
    if loop_profile:
        first, last = Vector(profile[0]), Vector(profile[-1])
        arclength.append(arclength[-1] + (first - last).length)
    ring_count = len(profile) if loop_profile else len(profile) - 1
    for i in range(ring_count):
        next_ring = (i + 1) % len(profile)
        for side in range(segments):
            neighbor = (side + 1) % segments
            a, b = i * segments + side, i * segments + neighbor
            c, d = next_ring * segments + neighbor, next_ring * segments + side
            faces.append((a, b, c, d))
            u0, u1 = side / segments, (side + 1) / segments
            v0, v1 = arclength[i] / arclength[-1], arclength[i + 1] / arclength[-1]
            uvs.append(((u0, v0), (u1, v0), (u1, v1), (u0, v1)))
    if not loop_profile:
        faces.extend((tuple(range(segments - 1, -1, -1)),
                      tuple(range(len(vertices) - segments, len(vertices)))))
        for face in faces[-2:]:
            uvs.append([(0.5 + cos(tau * i / segments) * 0.5,
                         0.5 + sin(tau * i / segments) * 0.5) for i in face])
    data.from_pydata(vertices, [], faces)
    data.update()
    layer = data.uv_layers.new(name="UVMap")
    for polygon, coords in zip(data.polygons, uvs):
        polygon.use_smooth = loop_profile or polygon.index < len(faces) - 2
        for index, coord in zip(polygon.loop_indices, coords):
            layer.uv[index].vector = coord
    data.materials.append(material)
    return data


def aim(obj, target):
    obj.rotation_euler = (Vector(target) - obj.location).to_track_quat("-Z", "Y").to_euler()


def framed_panel(parts, name, x, y, z, width, height, frame, insert, depth=0.043,
                 parent=None):
    """A raised field, recessed bead, and independent rail/stile grain."""
    rail = 0.055
    parts.box(name + " field", (x, y - 0.008, z), (width, depth, height),
              insert, 0.006, parent=parent, grain=2)
    for i, sign in enumerate((-1, 1)):
        parts.box(f"{name} stile {i}", (x + sign * (width - rail) / 2, y, z),
                  (rail, depth, height), frame, 0.005, parent=parent, grain=2)
        parts.box(f"{name} rail {i}", (x, y, z + sign * (height - rail) / 2),
                  (width - 2 * rail, depth, rail), frame, 0.005, parent=parent)
    inner_w, inner_h = width - 2 * rail, height - 2 * rail
    for sign in (-1, 1):
        parts.box(name + " inner bead", (x + sign * (inner_w - 0.010) / 2,
                  y + 0.003, z), (0.010, depth, inner_h), frame, 0.003, parent=parent, grain=2)
        parts.box(name + " inner bead", (x, y + 0.003, z + sign * (inner_h - 0.010) / 2),
                  (inner_w - 0.020, depth, 0.010), frame, 0.003, parent=parent)


def bar_top(parts, material):
    # The top and the sides of the tray cutout are one watertight solid.
    def rectangle(x, y, z):
        return [(x[0], y[0], z), (x[1], y[0], z), (x[1], y[1], z), (x[0], y[1], z)]

    outer_x, outer_y = BAR_X, (BAR_FRONT - 0.72, BAR_FRONT)
    hole_x = (TRAY_X[0] - 0.001, TRAY_X[1] + 0.001)
    hole_y = (TRAY_Y[0] - 0.001, TRAY_Y[1] + 0.001)
    bottom = BAR_TOP - 0.068
    vertices = (rectangle(outer_x, outer_y, bottom) + rectangle(outer_x, outer_y, BAR_TOP)
                + rectangle(hole_x, hole_y, bottom) + rectangle(hole_x, hole_y, BAR_TOP))
    faces, uvs = [], []
    for i in range(4):
        j = (i + 1) % 4
        side_axes = (0, 2) if i % 2 == 0 else (1, 2)
        for face, axes in (
            ((i, j, j + 4, i + 4), side_axes),
            ((i + 8, i + 12, j + 12, j + 8), side_axes),
            ((i + 4, j + 4, j + 12, i + 12), (0, 1)),
            ((i, i + 8, j + 8, j), (0, 1)),
        ):
            faces.append(face)
            uvs.append(projected_uv([vertices[k] for k in face], axes, (1.02, 1.02)))
    slab = parts.mesh("Bullnose oak plank slab with drip tray recess", vertices, faces, uvs,
                      material, smooth=True)
    outer = slab.vertex_groups.new(name="Bullnose perimeter")
    outer.add(list(range(8)), 1, "REPLACE")
    bevel(slab, 0.029, 7, outer.name, weighted_normals=False)
    inner = slab.vertex_groups.new(name="Tray recess edge")
    inner.add(list(range(8, 16)), 1, "REPLACE")
    bevel(slab, 0.001, 3, inner.name)


def drip_tray(parts, m):
    x0, x1 = TRAY_X
    y0, y1 = TRAY_Y
    center = (y0 + y1) / 2
    width, depth = x1 - x0, y1 - y0
    parts.box("Drip tray formed sump", (TAP_CENTER, center, 1.020), (width, depth, 0.012),
              m["steel"], 0.004)
    rails = [((x, center, 1.048), (0.009, depth - 0.012, 0.022))
             for x in (x0 + 0.0045, TAP_CENTER, x1 - 0.0045)]
    rails += [((TAP_CENTER, y, 1.048), (width, 0.006, 0.022))
              for y in (y0 + 0.003, y1 - 0.003)]
    parts.boxes("Double drip tray rim and divider", rails, m["steel"], 0.0015, repeat=(0.5, 0.5))
    for i, x in enumerate((TAP_CENTER - width / 4, TAP_CENTER + width / 4)):
        # Open stainless slots have real depth and a dark recessed sump.
        bars = [((x + (j - 24) * 0.0115, center, 1.054), (0.006, depth - 0.020, 0.006))
                for j in range(49)]
        parts.boxes(f"Removable slotted grate {i + 1}", bars, m["steel"], 0.0012,
                    repeat=(0.36, 0.36), segments=2)
        supports = [((x, y, 1.042), (width / 2 - 0.022, 0.010, 0.016)) for y in (0.32, 0.46)]
        parts.boxes(f"Grate underside ribs {i + 1}", supports, m["steel"], 0.002)


def foreground(scene, m):
    parts = Assembly(scene, "02 | Bar counter")
    oak, brass = m["oak"], m["brass"]
    x0, x1 = BAR_X
    center, width = (x0 + x1) / 2, x1 - x0
    parts.box("Counter cabinet carcass", (center, 0.286, 0.500),
              (width - 0.060, 0.438, 0.994), oak, 0.013)
    bar_top(parts, m["counter"])
    parts.box("Oak bead under bullnose", (center, BAR_FRONT - 0.046, 0.988),
              (width - 0.030, 0.042, 0.025), oak, 0.010)
    parts.box("Apron upper rail", (center, APRON_FACE - 0.023, 0.897),
              (width - 0.040, 0.046, 0.133), oak, 0.010)
    parts.box("Apron plinth", (center, APRON_FACE - 0.028, 0.067),
              (width - 0.030, 0.056, 0.134), oak, 0.011)
    pitch = (width - 0.075) / 5
    for index in range(5):
        x = center + (index - 2) * pitch
        framed_panel(parts, f"Bar apron {index + 1}", x, APRON_FACE - 0.0245, 0.475,
                     pitch - 0.028, 0.678, oak, m["panel"])
        parts.cylinder("Coat hook escutcheon", (x, APRON_FACE, 0.908),
                       (x, APRON_FACE + 0.008, 0.908),
                       0.015, brass)
        hook = [(x, APRON_FACE + 0.007 + 0.033 * sin(t), 0.895 - 0.020 * cos(t))
                for t in (0, 0.3, 0.6, 0.9, 1.2, 1.5, 1.8, 2.1, 2.4)]
        parts.tube("Curved apron coat hook", hook, 0.0048, brass, normal=(1, 0, 0), segments=16)
        parts.cylinder("Rounded hook tip", hook[-2], hook[-1], 0.006, brass, size=0.002)
    rail_y, rail_z = 0.820, 0.19
    parts.cylinder("Aged brass footrail", (x0 + 0.11, rail_y, rail_z),
                   (x1 - 0.11, rail_y, rail_z), 0.025, brass, size=0.004)
    for i in range(5):
        x = x0 + 0.19 + i * (width - 0.38) / 4
        parts.cylinder("Footrail collar", (x - 0.018, rail_y, rail_z),
                       (x + 0.018, rail_y, rail_z), 0.030, brass)
        parts.cylinder("Footrail floor plate", (x, rail_y - 0.044, 0.004),
                       (x, rail_y - 0.044, 0.013),
                       0.034, brass)
        parts.tube("Bent footrail support", [(x, rail_y - 0.044, 0.01),
                   (x, rail_y - 0.044, rail_z - 0.080), (x, rail_y - 0.040, rail_z - 0.059),
                   (x, rail_y - 0.028, rail_z - 0.038), (x, rail_y - 0.007, rail_z - 0.007)],
                   0.012, brass, normal=(1, 0, 0))
    drip_tray(parts, m)


@dataclass(frozen=True)
class TapBadge:
    file: str
    backing: str
    crop: tuple[float, float, float, float] | None = None
    coverage: tuple[float, float] = (1, 1)


TAP_BADGES = (
    TapBadge("guinness.jpg", "12131b", (212 / 700, 119 / 700, 310 / 700, 310 / 700)),
    TapBadge("pale.png", "08765e"),
    TapBadge("hells.png", "bc1426"),
    TapBadge("spitfire.png", "192843", coverage=(0.76, 0.78)),
    TapBadge("electric.jpg", "104632"),
    TapBadge("flight-mode-tap.jpg", "1c347c", (1.972 / 4.695, 1.286 / 3.277,
                                           1 / 4.695, 1 / 3.277)),
)


def tap_bridge(scene, m):
    parts = Assembly(scene, "03 | Six-tap bridge")
    brass, steel = m["brass"], m["steel"]
    y, foot_x = 0.157, 0.615
    elbow, spring_z = 0.150, 1.332
    crown_z = spring_z + elbow
    # Two quarter-circle elbows and a straight rail form one uninterrupted tube.
    left = [(-foot_x + elbow * (1 - cos(t)), y, spring_z + elbow * sin(t))
            for t in (pi * i / 48 for i in range(25))]
    right = [(-x, y, z) for x, y, z in reversed(left)]
    arch = [(-foot_x, y, BAR_TOP + 0.009), *left, *right, (foot_x, y, BAR_TOP + 0.009)]
    bridge = parts.tube("Single seamless curved brass bridge", arch, 0.043, brass, segments=64)
    for x in (-foot_x, foot_x):
        parts.cylinder("Dark flange bedding gasket", (x, y, BAR_TOP),
                       (x, y, BAR_TOP + 0.003), 0.076, m["gasket"])
        parts.lathe("Stepped bolted brass mounting flange", (x, y, BAR_TOP + 0.002),
                    ((0.071, 0), (0.075, 0.004), (0.075, 0.011), (0.073, 0.014),
                     (0.054, 0.014), (0.051, 0.025), (0.049, 0.040)), brass)
        for j in range(4):
            a = pi * (j + 0.5) / 2
            dx, dy = 0.063 * cos(a), 0.063 * sin(a)
            parts.cylinder("Bridge flange washer", (x + dx, y + dy, 1.074),
                           (x + dx, y + dy, 1.078), 0.0082, brass, size=0.0007)
            parts.cylinder("Hex-head bridge flange bolt", (x + dx, y + dy, 1.078),
                           (x + dx, y + dy, 1.086), 0.0064, brass, size=0.0009, segments=6)
        for z in (1.113, 1.273, 1.281):
            parts.cylinder("Turned brass leg collar", (x, y, z), (x, y, z + 0.007),
                           0.047 + 0.002 * (z > 1.27), brass, size=0.0015)
    for i, badge in enumerate(TAP_BADGES):
        # From +Y, screen left is +X.
        x = (2.5 - i) * 0.172
        parts.cylinder("Tap shank", (x, y + 0.024, crown_z - 0.017),
                       (x, 0.268, crown_z - 0.017), 0.021, steel)
        parts.cylinder("Hexagonal valve union", (x, 0.225, crown_z - 0.017),
                       (x, 0.245, crown_z - 0.017), 0.026, brass, segments=6)
        parts.cylinder("Brass medallion bezel", (x, 0.249, crown_z + 0.011),
                       (x, 0.278, crown_z + 0.011), 0.048, brass, size=0.003)
        parts.cylinder("Dark medallion press seal", (x, 0.276, crown_z + 0.011),
                       (x, 0.280, crown_z + 0.011), 0.0447, m["gasket"], size=0.0006)
        lens = print_material(f"Backlit {badge.file}", badge.file, badge.backing,
                              crop=badge.crop, coverage=badge.coverage, backlit=True)
        r, segments = 0.0438, 96
        rim = [(cos(tau * j / segments), sin(tau * j / segments)) for j in range(segments)]
        vertices = [(-r * u, 0, r * v) for u, v in rim]
        parts.mesh(f"TapLens_{i}", vertices, [tuple(range(segments))],
                   [[((1 + u) / 2, (1 + v) / 2) for u, v in rim]],
                   lens, (x, 0.2803, crown_z + 0.011))
        spout = [(x, 0.260, crown_z - 0.045), (x, 0.296, crown_z - 0.056),
                 (x, 0.322, crown_z - 0.067), (x, 0.347, crown_z - 0.082),
                 (x, 0.359, crown_z - 0.096), (x, 0.364, crown_z - 0.110),
                 (x, 0.364, crown_z - 0.127)]
        parts.tube("Swept stainless beer spout", spout, 0.009, steel, normal=(1, 0, 0),
                   segments=32)
        parts.cylinder("Turned outlet lip", (x, 0.364, crown_z - 0.132),
                       (x, 0.364, crown_z - 0.123), 0.011, steel, size=0.0017)
        parts.cylinder("Outlet bore", (x, 0.364, crown_z - 0.1324),
                       (x, 0.364, crown_z - 0.1320), 0.0069, m["void"], size=0.0001)
        axis = (0, -0.21, 1)
        parts.lathe("Turned handle ferrule", (x, 0.233, crown_z + 0.037),
                    ((0.017, 0), (0.019, 0.003), (0.018, 0.010), (0.011, 0.018),
                     (0.010, 0.036), (0.0105, 0.040)), steel, axis=axis)
        parts.lathe("Turned ebonised oak pull", (x, 0.225, crown_z + 0.075),
                    ((0.009, 0), (0.011, 0.004), (0.010, 0.012), (0.0092, 0.021),
                     (0.010, 0.046), (0.014, 0.100), (0.014, 0.119),
                     (0.012, 0.124), (0.008, 0.126)), m["handle"], axis=axis)
    for obj in parts.collection.objects:
        obj.location.x += TAP_CENTER
    # Keep the collar and flange contacts within reach of the local AO shader.
    fittings = [obj for obj in parts.collection.objects
                if obj.type == "MESH" and obj.data.materials[0] == brass]
    with bpy.context.temp_override(active_object=bridge, object=bridge, selected_editable_objects=fittings):
        bpy.ops.object.join()


def chalkboard(parts, m):
    mount = parts.empty("Left wall chalkboard mounting", (2.14, WALL_FACE + 0.015, 1.566))
    width, height = 0.66, 0.98
    parts.box("Chalkboard backing", (0, 0, 0), (width, 0.030, height),
              m["panel"], 0.007, parent=mount)
    for sign in (-1, 1):
        for inset, rail, depth in ((0, 0.052, 0.031), (0.052, 0.013, 0.022)):
            w, h = width - 2 * inset, height - 2 * inset
            parts.box("Oak chalkboard stile", (sign * (w - rail) / 2, 0.021, 0),
                      (rail, depth, h), m["oak"], 0.004, parent=mount, grain=2)
            parts.box("Oak chalkboard rail", (0, 0.021, sign * (h - rail) / 2),
                      (w - 2 * rail, depth, rail), m["oak"], 0.004, parent=mount)
    slate = parts.boxes("Chalkboard_Face", [((0, 0, 0), (0.539, 0.012, 0.859))],
                       m["slate"], 0.002, location=(0, 0.017, 0), parent=mount,
                       face_uv=[((0, 0), (1, 0), (1, 1), (0, 1))])

    def chalk(name, body, x, z, size, align="LEFT"):
        data = bpy.data.curves.new(name, "FONT")
        if font := chalk_font():
            data.font = font
        data.body = body
        data.size = size
        data.align_x = align
        data.space_character = 1.05
        data.materials.append(m["chalk"])
        text = parts.object(name, data, (x, 0.0065, z), slate)
        text.rotation_euler = (pi / 2, 0, pi)

    chalk("House pours heading", "HOUSE POURS", 0, 0.268, 0.060, "CENTER")
    parts.box("Chalk underline", (0, 0.024, 0.234), (0.425, 0.0005, 0.0024),
              m["chalk"], 0.0001, parent=mount)
    for index, (name, abv) in enumerate((("BEST BITTER", "4.2%"),
                                         ("PALE ALE", "4.5%"),
                                         ("LONDON STOUT", "4.8%"))):
        z = 0.128 - index * 0.119
        chalk(name, name, 0.218, z, 0.044)
        chalk(name + " ABV", abv, -0.218, z, 0.044, "RIGHT")
    return mount


def right_wall_window(parts, m, wall_face):
    y0, y1 = -0.48, 1.52
    z0, z1 = 1.04, 2.38
    y, z = (y0 + y1) / 2, (z0 + z1) / 2
    width, height = y1 - y0, z1 - z0
    wall_end = ((-1.17, -0.01), (2.91, -0.01), (2.91, 2.65), (-1.17, 2.65))
    opening = ((y0, z0), (y1, z0), (y1, z1), (y0, z1))
    vertices = [(x, yy, zz) for x in (wall_face, wall_face - 0.18)
                for yy, zz in (*wall_end, *opening)]
    faces, uvs = [], []
    for i in range(4):
        j = (i + 1) % 4
        for face, axes in (
            ((i, j, j + 4, i + 4), (1, 2)),
            ((i + 8, i + 12, j + 12, j + 8), (1, 2)),
            ((i, i + 8, j + 8, j), (1, 0) if i % 2 == 0 else (0, 2)),
            ((i + 4, j + 4, j + 12, i + 12), (1, 0) if i % 2 == 0 else (0, 2)),
        ):
            faces.append(face)
            uvs.append(projected_uv([vertices[k] for k in face], axes, (0.85, 0.85), None))
    parts.mesh("Right wall return with window opening", vertices, faces, uvs, m["plaster"])

    oak = m["handle"]
    for x, depth, trim, lap, edge in (
        (wall_face + 0.009, 0.029, 0.067, 0.058, 0.007),
        (wall_face + 0.022, 0.025, 0.022, 0.034, 0.005),
        (wall_face - 0.135, 0.062, 0.053, 0.005, 0.005),
    ):
        parts.box("Oak window head moulding", (x, y, z1 + lap - trim / 2),
                  (depth, width + 2 * lap, trim), oak, edge)
        for side in (-1, 1):
            parts.box("Oak window casing stile", (x, y + side * (width / 2 + lap - trim / 2),
                                                   z + (lap - trim) / 2),
                      (depth, trim, height + lap - trim), oak, edge, grain=2)
    parts.box("Projecting oak window sill", (wall_face - 0.052, y, z0 - 0.021),
              (0.215, width + 0.16, 0.042), oak, 0.007)
    parts.box("Oak sill apron", (wall_face + 0.012, y, z0 - 0.065),
              (0.033, width + 0.10, 0.048), oak, 0.005)
    sash_x = wall_face - 0.135
    parts.box("Oak window bottom rail", (sash_x, y, z0 + 0.024),
              (0.062, width, 0.048), oak, 0.005)
    for offset in (-width / 4, 0, width / 4):
        parts.box("Oak Georgian mullion", (sash_x, y + offset, z),
                  (0.047, 0.035, height - 0.075), oak, 0.005, grain=2)
    parts.box("Oak Georgian transom", (sash_x, y, z),
              (0.049, width - 0.092, 0.042), oak, 0.005)

    uv = [[(0, 0), (1, 0), (1, 1), (0, 1)]]
    glass, _, shader = surface("Clear Soho window glass", "eef5ff", 0.065, ior=1.5)
    shader.inputs["Alpha"].default_value = 0.12
    glass_x = sash_x - 0.012
    glazing = parts.mesh("Soho window glass", [(glass_x, yy, zz) for yy, zz in opening],
                         [(0, 1, 2, 3)], uv, glass)
    glazing["skip_lightmap"] = True

    street, tree, shader = surface(STREET_MATERIAL, "000000", 1, emission=0.78, specular=0)
    photo = load_image(HERE / "assets" / "london_street_night.jpg")
    tree.links.new(image_node(tree, photo).outputs["Color"], shader.inputs["Emission Color"])
    # Center on the view through the reveal and preserve the photograph's aspect ratio.
    street_y = y - 0.30
    half_width = (width + 1.20) / 2
    half_height = half_width * photo.size[1] / photo.size[0]
    exterior = parts.mesh("Soho street backdrop", [
        (-3.30, street_y - half_width, z - half_height),
        (-3.30, street_y + half_width, z - half_height),
        (-3.30, street_y + half_width, z + half_height),
        (-3.30, street_y - half_width, z + half_height),
    ], [(0, 1, 2, 3)], uv, street)
    exterior["skip_lightmap"] = True
    parts.area("Cool Soho window spill", (-2.95, y, 1.89), (-1.30, y, BAR_TOP),
               7, 5400, 0.60, 0.45, 100)


def architecture(scene, m):
    parts = Assembly(scene, "01 | Room shell and chalkboard")
    oak, plaster = m["oak"], m["plaster"]
    parts.box("Room floor", (0, 1.15, -0.053), (5.72, 4.95, 0.100), m["floor"], 0.008,
              repeat=(1.60, 1.60))
    parts.box("Warm lime-plaster back wall", (0, WALL_FACE - 0.0825, 1.320),
              (5.58, 0.165, 2.66), plaster, 0.012)
    parts.box("Left lime-plaster wall", (2.725, 0.137, 1.32), (0.106, 2.61, 2.66),
              plaster, 0.012)
    right_wall_face = -2.670
    right_wall_window(parts, m, right_wall_face)
    wainscot = m["wainscot"]
    for name, x, y, width, rotation, panels in (
        ("Below chalkboard", 2.024, WALL_FACE, 1.312, 0, 3),
        ("Left wall return", 2.672, 0.137, 2.60, pi / 2, 6),
        ("Right wall return", right_wall_face, 0.87, 4.08, -pi / 2, 9),
    ):
        mount = parts.empty(name + " wainscot mounting", (x, y, 0))
        mount.rotation_euler.z = rotation
        for z, depth, height in ((0.433, 0.036, 0.849), (0.064, 0.056, 0.120),
                                 (0.868, 0.061, 0.046), (0.896, 0.072, 0.022)):
            parts.box("Bottle-green oak wainscot boards and rail", (0, depth / 2, z),
                      (width, depth, height), wainscot, 0.007, parent=mount)
        pitch = width / panels
        for i in range(panels):
            framed_panel(parts, "Recessed green wainscot", (i + 0.5) * pitch - width / 2,
                         0.040, 0.456, pitch - 0.014, 0.678,
                         wainscot, wainscot, depth=0.021, parent=mount)
    board = chalkboard(parts, m)
    parts.box("Coffered plaster ceiling", (0, 0.91, 2.698), (5.65, 4.65, 0.096),
              m["ceiling"], 0.014)
    parts.box("Left coffer soffit", (2.245, 0.91, 2.590), (0.54, 4.65, 0.123),
              m["ceiling"], 0.015)
    for x in (-1.712, 0.025, 1.746):
        parts.box("Dark timber ceiling beam", (x, 0.32, 2.609), (0.095, 3.40, 0.083),
                  oak, 0.007, grain=1)
    for y in (-0.61, 0.82, 1.72):
        parts.box("Cross beam", (-0.24, y, 2.609), (4.43, 0.093, 0.083), oak, 0.007)
    return board


BAY_EDGES = (-0.477, 0.437, 1.355)
RETURN_EDGES = (-0.367, 0.367)
GANTRY_X = (-2.591, 1.394)
DISPLAY_SHELVES = (1.105, 1.428, 1.743, 2.116)


def metro_tiles(parts, m, name, x0, x1, z0, z1, rng):
    pitch_x, pitch_z, joint = 0.178, 0.064, 0.0028
    parts.box(name + " mortar", ((x0 + x1) / 2, -1.119, (z0 + z1) / 2),
              (x1 - x0, 0.026, z1 - z0), m["grout"], 0.0025)
    tiles, uvs = [], []
    row, bottom = 0, z0
    while bottom < z1:
        left = x0 - (row % 2) * pitch_x / 2
        while left < x1:
            xl, xr = max(left, x0) + joint / 2, min(left + pitch_x, x1) - joint / 2
            zb, zt = bottom + joint / 2, min(bottom + pitch_z, z1) - joint / 2
            if xr - xl > 0.008 and zt - zb > 0.008:
                tiles.append((((xl + xr) / 2, -1.104, (zb + zt) / 2),
                              (xr - xl, 0.012, zt - zb)))
                # Rotate a finger tile from the atlas. Keep its baked edge normal
                # and glaze, with the running bond and actual mortar built in mesh.
                cell_u = (8.3 + rng.randrange(31) * 15.55) / 512
                cell_v = (5.5 + rng.randrange(9) * 51.25) / 512
                u0 = cell_u + ((zb - bottom) / pitch_z) * 0.028
                u1 = cell_u + ((zt - bottom) / pitch_z) * 0.028
                v0 = 1 - cell_v - ((xr - left) / pitch_x) * 0.098
                v1 = 1 - cell_v - ((xl - left) / pitch_x) * 0.098
                uvs.append(((u0, v0), (u0, v1), (u1, v1), (u1, v0)))
            left += pitch_x
        row += 1
        bottom += pitch_z
    parts.boxes(name + " beveled glazed tiles", tiles, m["tile"], 0.0016, segments=3,
                face_uv=uvs, tile_rng=rng)


def display_bay(parts, m, i, left, right, rng):
    oak, brass = m["oak"], m["brass"]
    x, width = (left + right) / 2, right - left - 0.078
    metro_tiles(parts, m, f"Bay {i + 1}", left + 0.038, right - 0.038, 1.095, 2.122, rng)
    parts.box("Smoked mirror upper backing", (x, -1.114, 2.292), (width, 0.017, 0.346),
              m["mirror"], 0.002)
    parts.box("Mirror divider", (x, -1.099, 2.292), (0.014, 0.014, 0.346),
              oak, 0.003, grain=2)
    for shelf in (*DISPLAY_SHELVES, 2.470):
        parts.box("Deep oak bottle shelf", (x, -0.891, shelf - 0.022), (width, 0.430, 0.044),
                  oak, 0.006)
        parts.box("Deep light shield and shelf lip", (x, -0.673, shelf - 0.030),
                  (width, 0.029, 0.060), oak, 0.0055)
    for shelf in (*DISPLAY_SHELVES[1:], 2.470):
        strip_y, strip_z = -1.013, shelf - 0.051
        parts.box("Recessed shelf diffuser", (x, strip_y, strip_z + 0.005),
                  (width - 0.075, 0.012, 0.009), m["diffuser"], 0.0018)
        parts.area("Warm grazing shelf strip", (x, strip_y, strip_z - 0.002),
                   (x, -1.103, shelf - 0.278), 0.85 if shelf > 2.4 else 1.05,
                   2600, width - 0.080, 0.012, 68)
    parts.box("Lower cupboard back", (x, -1.091, 0.482), (width, 0.031, 0.768), oak, 0.006)
    parts.box("Lower glassware cupboard shelf", (x, -0.839, 0.517),
              (width, 0.462, 0.036), oak, 0.006)
    framed_panel(parts, "Oak lower cupboard door", x, -0.602, 0.285, width,
                 0.425, oak, m["panel"])
    parts.cylinder("Lower cupboard brass button", (x, -0.575, 0.418),
                   (x, -0.550, 0.418), 0.011, brass)


def gantry_pilaster(parts, m, x):
    parts.box("Gantry upper oak pilaster", (x, -0.838, 1.715),
              (0.079, 0.568, 1.593), m["oak"], 0.008, grain=2)
    parts.box("Gantry pilaster bead", (x, -0.549, 1.725), (0.029, 0.016, 1.557),
              m["panel"], 0.0045, grain=2)
    parts.box("Gantry lower stile", (x, -0.826, 0.454), (0.082, 0.54, 0.844),
              m["oak"], 0.006, grain=2)


def place_gantry_return(parts):
    # Build and stock the return in the same coordinates as a straight bay, then
    # turn the whole bay, including its light directions, into the inside corner.
    objects = tuple(parts.collection.objects)
    mount = parts.empty("Gantry right-angle return", (0.241, -0.799, 0))
    mount.rotation_euler.z = -pi / 2
    for obj in objects:
        obj.parent = mount


@cache
def chalk_font():
    path = Path("/System/Library/Fonts/Supplemental/Chalkduster.ttf")
    return bpy.data.fonts.load(str(path)) if path.is_file() else None


@cache
def serif_font():
    path = Path("/System/Library/Fonts/Supplemental/STIXTwoText.ttf")
    return bpy.data.fonts.load(str(path)) if path.is_file() else None


def serif_lettering(parts, name, body, position, size, material, *, angle=pi / 2,
                    extrusion=0, tracking=1, bevel_depth=0):
    text = bpy.data.curves.new(name, "FONT")
    if font := serif_font():
        text.font = font
    text.body = body
    text.align_x = "CENTER"
    text.size = size
    text.space_character = tracking
    text.extrude = extrusion
    text.bevel_depth = bevel_depth
    text.bevel_resolution = 2
    text.materials.append(material)
    obj = parts.object(name, text, position)
    obj.rotation_euler = (pi / 2, 0, angle + pi / 2)
    return obj


def back_bar(scene, m):
    parts = Assembly(scene, "04 | Oak gantry and display bays")
    oak, brass = m["oak"], m["brass"]
    rng = Random(807)
    x0, x1 = GANTRY_X
    cx, width = (x0 + x1) / 2, x1 - x0
    cooler_gable = COOLER_X[1] + 0.007
    parts.box("Gantry countertop", ((cooler_gable + x1) / 2, -0.854, 1.078),
              (x1 - cooler_gable, 0.646, 0.050), m["back_counter"], 0.015)
    parts.box("Raised oak cooler counter", ((x0 + cooler_gable) / 2, -0.854, COOLER_Z[0] - 0.027),
              (cooler_gable - x0, 0.646, 0.050),
              m["back_counter"], 0.015)
    for z, y, d, h in ((2.406, -0.833, 0.598, 0.038),
                      (2.484, -0.815, 0.632, 0.133),
                      (2.564, -0.788, 0.695, 0.036)):
        parts.box("Stepped dark oak crown moulding", (cx, y, z), (width, d, h),
                  oak, 0.006)
    sign = serif_lettering(parts, "JABRIEL'S gold-leaf crown inlay", "JABRIEL'S",
                           (0.385, -0.4984, 2.474), 0.164, m["gold_leaf"],
                           extrusion=0.0006, tracking=1.16, bevel_depth=0.00032)
    sign.data.align_y = "CENTER"
    for x in (*BAY_EDGES, COOLER_X[0] - 0.032, COOLER_X[1] + 0.032, -2.548):
        gantry_pilaster(parts, m, x)
    for i, (left, right) in enumerate(zip(BAY_EDGES, BAY_EDGES[1:])):
        display_bay(parts, m, i, left, right, rng)
    display_stock(parts, m, BAY_EDGES, (("spirit", "tulip"), ("mug", "tulip"),
                                       ("spirit", "tulip"), ("spirit", "spirit")), rng)
    back_counter_tools(parts, m)
    parts.box("Gantry plinth and toe kick", (cx, -0.755, 0.052),
              (width - 0.035, 0.345, 0.100), oak, 0.010)
    cooler_center = sum(COOLER_X) / 2
    for x, offset in ((cooler_center - 0.322, 0.232), (cooler_center + 0.322, -0.232)):
        framed_panel(parts, "Cabinet over cooler", x, -0.590, 2.316, 0.628, 0.233,
                     oak, m["panel"])
        parts.cylinder("Solid brass cupboard pull", (x + offset, -0.565, 2.247),
                       (x + offset, -0.537, 2.247), 0.013, brass, size=0.003)
    for z, height in ((0.464, 0.732), (1.675, 1.522)):
        framed_panel(parts, "Outer oak cooler gable", -2.402, -0.615, z, 0.246,
                     height, oak, m["panel"])

    side = Assembly(scene, "04b | Gantry return")
    left, right = RETURN_EDGES
    display_bay(side, m, 2, left, right, rng)
    display_stock(side, m, RETURN_EDGES, (("tulip",), ("spirit",), ("tulip",), ("spirit",)), rng)
    gantry_pilaster(side, m, RETURN_EDGES[1])
    side.box("Open end oak column", (RETURN_EDGES[0], -0.638, 1.779),
             (0.070, 0.169, 1.394), oak, 0.008, grain=2)
    parts.box("Oak end gable beside plaster wall", (BAY_EDGES[-1], -0.847, 1.675),
              (0.065, 0.590, 1.515), oak, 0.007, grain=2)
    side.box("Corner return counter", (0, -0.883, 1.078), (0.818, 0.568, 0.051),
             m["back_counter"], 0.012)
    side.box("Return crown", (0, -0.838, 2.492), (0.816, 0.587, 0.113), oak, 0.007)
    side.box("Return toe kick", (0, -0.838, 0.052), (0.812, 0.494, 0.100), oak, 0.008)
    place_gantry_return(side)
    return (*parts.collection.objects, *side.collection.objects)


def assert_chalkboard_clear(mount, gantry):
    bpy.context.view_layer.update()

    def bounds(objects):
        points = [obj.matrix_world @ Vector(corner)
                  for obj in objects if obj.type in {"MESH", "FONT"} for corner in obj.bound_box]
        return tuple((min(point[axis] for point in points), max(point[axis] for point in points))
                     for axis in range(3))

    board = bounds(mount.children_recursive)
    assert isclose(board[1][0], WALL_FACE, abs_tol=0.00001), "Chalkboard backing must sit flush"
    for obj in gantry:
        if obj.type not in {"MESH", "FONT"}:
            continue
        obstacle = bounds((obj,))
        assert any(b1 <= g0 or g1 <= b0 for (b0, b1), (g0, g1) in zip(board, obstacle)), (
            f"Chalkboard intersects {obj.name}"
        )
        assert board[0][0] - obstacle[0][1] >= 0.18, (
            f"Chalkboard must clear {obj.name} by at least 0.18 m"
        )


def poured_pint(parts, m):
    x, y = -0.85, 0.625
    mat_z, glass_z = BAR_TOP + 0.0028, BAR_TOP + 0.00285
    mat, tree, shader = surface("Unbleached pulp beer mat", "c9b187", 0.86)
    noise_bump(tree, shader, 670, 0.00055, 0.35)
    parts.cylinder("Round pressed cardboard beer mat", (x, y, BAR_TOP), (x, y, mat_z),
                   0.058, mat, size=0.0005)
    for r, width in ((0.049, 0.0014), (0.052, 0.0007)):
        parts.lathe("Oxblood ink ring on beer mat", (x, y, mat_z + 0.00005),
                    ((r + width, -0.0001), (r + width, 0), (r, 0), (r, -0.0001)),
                    m["burgundy"], loop_profile=True)

    # Nonic pint with a thick heel, a shoulder bulge and a thin rolled lip.
    glass = ((0.024, 0.0015), (0.029, 0), (0.031, 0.002), (0.032, 0.006),
             (0.034, 0.040), (0.037, 0.088), (0.039, 0.122), (0.043, 0.135),
             (0.044, 0.143), (0.043, 0.151), (0.040, 0.160), (0.040, 0.171),
             (0.0398, 0.172), (0.0387, 0.172), (0.0379, 0.1707), (0.038, 0.160),
             (0.041, 0.151), (0.042, 0.143), (0.041, 0.135), (0.037, 0.122),
             (0.035, 0.088), (0.032, 0.040), (0.029, 0.012), (0.027, 0.009))
    parts.lathe("Nonic pint glass, thick heel and rolled lip", (x, y, glass_z),
                glass, m["drinkware"], segments=96)
    beer = clear_glass("Fresh golden bitter", "ffe1a4", 0.008, shadow_color="e7a65c",
                       ior=1.34, absorption=(linear_rgb("ffb042"), 6.5))
    parts.lathe("Golden bitter fill and meniscus", (x, y, glass_z),
                ((0.0265, 0.0093), (0.0286, 0.013), (0.0317, 0.040), (0.0347, 0.088),
                 (0.0367, 0.122), (0.0407, 0.135), (0.0417, 0.1428),
                 (0.0406, 0.148), (0.038, 0.149)), beer, segments=96)
    foam, tree, shader = surface("Creamy bitter head", "fff0d3", 0.47, specular=0.31)
    input_value(shader, ("Subsurface Weight",), 0.06)
    noise = noise_bump(tree, shader, 1200, 0.0018, 0.47)
    cream = mix_color(tree, "MIX", 1, rgba("dcc19e"), rgba("fff6de"))
    tree.links.new(noise, cream.inputs[0])
    tree.links.new(cream.outputs[0], shader.inputs["Base Color"])
    parts.lathe("Fresh foam cap with a softly risen centre", (x, y, glass_z),
                ((0.0407, 0.148), (0.0406, 0.151), (0.0378, 0.160),
                 (0.0375, 0.1645), (0.033, 0.1675), (0.025, 0.1688),
                 (0.011, 0.1693), (0.002, 0.1691)), foam, segments=96)


def counter_details(scene, m):
    parts = Assembly(scene, "10 | Counter props")
    poured_pint(parts, m)

    x, y = -1.225, 0.535
    parts.lathe("Ribbed amber glass votive", (x, y, BAR_TOP),
                ((0.033, 0.001), (0.039, 0), (0.043, 0.006), (0.043, 0.014),
                 (0.045, 0.060), (0.047, 0.072), (0.045, 0.075), (0.041, 0.074),
                 (0.039, 0.068), (0.037, 0.017), (0.034, 0.010), (0.027, 0.009)),
                m["votive"], segments=144, flutes=(24, 0.0011, "rib"))
    parts.cylinder("Beeswax votive candle", (x, y, BAR_TOP + 0.010),
                   (x, y, BAR_TOP + 0.035), 0.031, m["ivory"])
    parts.cylinder("Blackened cotton wick", (x, y, BAR_TOP + 0.035),
                   (x + 0.001, y, BAR_TOP + 0.044), 0.0008, m["gasket"], segments=12)
    flame = surface("Candle flame", "ffb462", emission=13)[0]
    parts.lathe("Votive flame", (x + 0.001, y, BAR_TOP + 0.041),
                ((0.0010, 0), (0.0039, 0.004), (0.0043, 0.011),
                 (0.0024, 0.017), (0.0003, 0.023)), flame, axis=(0.12, -0.07, 1),
                segments=32)
    glow = bpy.data.lights.new("2200K votive glow", "POINT")
    glow.energy, glow.shadow_soft_size = 3, 0.019
    glow.use_temperature, glow.temperature = True, 2200
    parts.object(glow.name, glow, (x, y, BAR_TOP + 0.063))

    x, y = 1.69, 0.488
    caddy = parts.empty("Oak beer mat caddy", (x, y, BAR_TOP))
    caddy.rotation_euler.z = radians(-11)
    parts.box("Dark oak beer mat caddy base", (0, 0, 0.009), (0.151, 0.139, 0.018),
              m["oak"], 0.004, parent=caddy)
    for side in (-1, 1):
        parts.box("Oak beer mat caddy cheek", (side * 0.065, -0.007, 0.027),
                  (0.021, 0.122, 0.044), m["oak"], 0.007, parent=caddy)
    for i, key in enumerate(("ivory", "olive", "ivory", "burgundy", "ivory")):
        mat = parts.box("Vintage square beer mat", (0.002 * sin(i), 0.003 + 0.002 * cos(i),
                                                   0.020 + i * 0.004),
                        (0.104, 0.105, 0.0038), m[key], 0.0015, parent=caddy)
        mat.rotation_euler.z = radians(4 * sin(i * 2))
    parts.lathe("Faded brewery roundel on top beer mat", (0, 0.003, 0.038),
                ((0.034, -0.0003), (0.034, 0), (0.026, 0), (0.026, -0.0003)),
                m["burgundy"], parent=caddy, loop_profile=True)
    parts.cylinder("Bottle-green medallion on top beer mat", (0, 0.003, 0.0377),
                   (0, 0.003, 0.038), 0.023, m["olive"], parent=caddy)
    linen_bar_cloth(parts, m)


def linen_bar_cloth(parts, m):
    linen, tree, shader = surface("Natural oatmeal bar linen", "d4c3a8", 0.86)
    noise_bump(tree, shader, 1150, 0.00053, 0.44)
    input_value(shader, ("Sheen Weight",), 0.24)
    # The folded cloth follows the oak roll over the rear edge of the bar.
    drape = ((0.008, -0.039), (0.018, -0.023), (0.031, -0.009), (0.043, -0.001),
             (0.055, 0.004), (0.070, 0.007), (0.091, 0.008), (0.122, 0.007),
             (0.149, 0.008), (0.177, 0.006), (0.202, 0.007), (0.220, 0.005))
    width_segments = 24
    for layer in range(2):
        vertices, faces, uvs = [], [], []
        for j, (y, z) in enumerate(drape):
            for i in range(width_segments + 1):
                u = i / width_segments
                vertices.append((1.268 + (u - 0.5) * (0.193 - 0.010 * layer)
                                 + 0.015 * y + 0.004 * sin(6 * y + layer),
                                 y + 0.014 * (u - 0.5) + 0.006 * layer,
                                 BAR_TOP + z + 0.005 * layer
                                 + 0.003 * sin(tau * u * 2.2 + j * 0.37)
                                 + 0.002 * cos(tau * u * 3 - 0.24 * j)))
        for j in range(len(drape) - 1):
            for i in range(width_segments):
                a = j * (width_segments + 1) + i
                face = (a, a + 1, a + width_segments + 2, a + width_segments + 1)
                faces.append(face)
                uvs.append(projected_uv([vertices[k] for k in face], (0, 1), (0.2, 0.2)))
        cloth = parts.mesh("Fold of oatmeal linen", vertices, faces, uvs, linen, smooth=True)
        subdivision = cloth.modifiers.new("Soft folds", "SUBSURF")
        subdivision.levels = subdivision.render_levels = 2
        cloth.modifiers.new("Linen thickness", "SOLIDIFY").thickness = 0.0015
    stride = width_segments + 1
    for start in (0, len(vertices) - stride):
        row = vertices[start:start + stride]
        parts.tube("Neatly rolled cloth hem", row, 0.0021, linen, segments=10)
    edge = len(vertices) - 2 * stride
    for offset in (0.001, 0.006):
        ribbon = [(x, y + offset, z + 0.00085) for x, y, z in vertices[edge:edge + stride]]
        parts.tube("Fine woven selvedge stripe", ribbon, 0.00095, m["cord"], segments=8)


def pub_stool(scene, m):
    parts = Assembly(scene, "11 | Tufted oak pub stool")
    x, y = 2.17, 1.79
    leather, tree, shader = surface("Aged deep brown hide", "49281e", 0.55)
    grain = noise_bump(tree, shader, 620, 0.0009, 0.32)
    coords = tree.nodes.new("ShaderNodeTexCoord")
    polish = noise(tree, coords.outputs["Object"], 21, 5)
    tree.links.new(remap(tree, polish, (0.28, 0.72), (0.45, 0.65)), shader.inputs["Roughness"])
    shader.inputs["Sheen Weight"].default_value = 0.10
    dye = mix_color(tree, "MIX", 1, rgba("351c14"), rgba("664331"))
    tree.links.new(grain, dye.inputs[0])
    tree.links.new(dye.outputs[0], shader.inputs["Base Color"])

    parts.lathe("Turned oak stool seat rail", (x, y, 0.738),
                ((0.152, 0), (0.171, 0.007), (0.181, 0.016), (0.181, 0.030),
                 (0.176, 0.038), (0.159, 0.042)), m["oak"])
    for i in range(4):
        angle = radians(24) + tau * i / 4
        horizontal = Vector((cos(angle), sin(angle), 0))
        start = Vector((x, y, 0)) + 0.196 * horizontal
        axis = UP * 0.75 - 0.074 * horizontal
        profile = ((0.013, 0), (0.016, 0.047), (0.017, 0.111), (0.020, 0.205),
                   (0.020, 0.22), (0.016, 0.24), (0.021, 0.262), (0.024, 0.281),
                   (0.020, 0.308), (0.016, 0.331), (0.015, 0.389), (0.019, 0.489),
                   (0.024, 0.553), (0.025, 0.576), (0.021, 0.603), (0.024, 0.625),
                   (0.025, 0.665), (0.023, 0.716), (0.020, 0.752))
        parts.lathe("Splayed turned-oak stool leg", start, profile, m["oak"], axis=axis)
    for radius, height, gauge, material in ((0.174, 0.272, 0.010, m["brass"]),
                                            (0.179, 0.774, 0.0034, leather)):
        ring = [(x + radius * cos(t), y + radius * sin(t), height)
                for t in (tau * i / 96 for i in range(97))]
        name = "Aged brass stool footring" if material == m["brass"] else "Leather piped welt"
        parts.tube(name, ring, gauge, material, normal=(0, 0, 1), segments=12)

    buttons = [(0, 0)] + [(0.091 * cos(tau * i / 5), 0.091 * sin(tau * i / 5))
                           for i in range(5)]
    radii = (0.001, 0.009, 0.019, 0.032, 0.047, 0.063, 0.078, 0.089, 0.099,
             0.112, 0.128, 0.144, 0.157, 0.167, 0.174, 0.179, 0.182, 0.182, 0.178)
    heights = (0.822, 0.822, 0.822, 0.822, 0.822, 0.821, 0.820, 0.819, 0.818,
               0.817, 0.815, 0.812, 0.807, 0.801, 0.794, 0.787, 0.779, 0.774, 0.770)
    sides = 96
    vertices, faces, uvs = [], [], []
    for radius, height in zip(radii, heights):
        for i in range(sides):
            angle = tau * i / sides
            u, v = radius * cos(angle), radius * sin(angle)
            tuft = sum(0.010 * exp(-((u - a) ** 2 + (v - b) ** 2) / 0.00020)
                       for a, b in buttons)
            vertices.append((u, v, height - tuft))
    for j in range(len(radii) - 1):
        for i in range(sides):
            a, b = j * sides + i, j * sides + (i + 1) % sides
            face = (a, a + sides, b + sides, b)
            faces.append(face)
            uvs.append(projected_uv([vertices[k] for k in face], (0, 1), (0.36, 0.36)))
    for ring in (tuple(range(sides)), tuple(reversed(range(len(vertices) - sides, len(vertices))))):
        faces.append(ring)
        uvs.append(projected_uv([vertices[k] for k in ring], (0, 1), (0.36, 0.36)))
    parts.mesh("Hand-tufted leather stool cushion", vertices, faces, uvs, leather,
               (x, y, 0), smooth=True)
    for u, v in buttons:
        height = 0.809 if u or v else 0.812
        parts.cylinder("Leather-covered tuft button", (x + u, y + v, height - 0.002),
                       (x + u, y + v, height + 0.002), 0.010, leather, size=0.0015)


def left_wall_details(scene, m):
    parts = Assembly(scene, "12 | Plaster wall practical and ivy")
    x, y, z = 1.672, WALL_FACE, 1.939
    brass = m["brass"]
    parts.cylinder("Aged brass wall sconce backplate", (x, y, z), (x, y + 0.015, z),
                   0.059, brass, size=0.004)
    parts.tube("Curved brass sconce arm",
               [(x, y + 0.009, z - 0.021), (x, y + 0.042, z - 0.039),
                (x, y + 0.091, z - 0.048), (x, y + 0.128, z - 0.043),
                (x, y + 0.147, z - 0.017), (x, y + 0.151, z + 0.018)],
               0.010, brass, normal=(1, 0, 0))
    lamp_y = y + 0.151
    parts.lathe("Brass sconce shade gallery and rim", (x, lamp_y, z + 0.011),
                ((0.015, 0), (0.027, 0.006), (0.031, 0.013), (0.049, 0.017),
                 (0.054, 0.021), (0.054, 0.028), (0.050, 0.031)), brass)
    amber = surface("Frosted honey glass for the wall sconce", "ffd297", 0.33,
                    transmission=0.35, emission=1.15)[0]
    parts.lathe("Frosted amber tulip sconce shade", (x, lamp_y, z + 0.037),
                ((0.048, 0), (0.050, 0.009), (0.058, 0.046), (0.064, 0.086),
                 (0.066, 0.091), (0.064, 0.094), (0.061, 0.091), (0.060, 0.084),
                 (0.055, 0.046), (0.046, 0.008), (0.045, 0)), amber,
                segments=120, flutes=(15, 0.0016, "rib"), loop_profile=True)
    parts.area("2400K sconce pool on lime plaster", (x, y + 0.081, z + 0.101),
               (x + 0.037, y, z + 0.153), 1.7, 2400, 0.092, 0.072, 128)
    parts.area("Sconce spill across the chalkboard", (x, y + 0.245, z + 0.070),
               (2.10, y + 0.025, 1.62), 4.2, 3000, 0.060, 0.078, 82)

    x, z = 1.716, 2.259
    shelf_y = y + 0.098
    parts.box("Oak bracket shelf beside the gantry", (x, shelf_y, z - 0.013),
              (0.226, 0.196, 0.026), m["oak"], 0.004)
    for sign in (-1, 1):
        xx = x + sign * 0.071
        parts.tube("Curved brass shelf bracket",
                   [(xx, y + 0.007, z - 0.117), (xx, y + 0.016, z - 0.084),
                    (xx, y + 0.060, z - 0.065), (xx, y + 0.098, z - 0.051),
                    (xx, y + 0.134, z - 0.025)], 0.006, brass, normal=(1, 0, 0))
    terra, tree, shader = surface("Weathered terracotta pot", "914c34", 0.74)
    noise_bump(tree, shader, 260, 0.00075, 0.25)
    parts.lathe("Small rolled-rim terracotta ivy pot", (x, shelf_y, z),
                ((0.036, 0), (0.041, 0.004), (0.044, 0.012), (0.056, 0.084),
                 (0.061, 0.089), (0.061, 0.105), (0.058, 0.109), (0.053, 0.106),
                 (0.052, 0.089), (0.038, 0.012), (0.035, 0.010)), terra)
    parts.cylinder("Dark soil inside ivy pot", (x, shelf_y, z + 0.087),
                   (x, shelf_y, z + 0.093), 0.052, m["soil"])
    trailing_ivy(parts, x, shelf_y, z + 0.095)


def trailing_ivy(parts, x, y, z):
    leaves = []
    for color in ("47613a", "596d3d", "394f30"):
        leaf, tree, shader = surface("Ivy leaf", color, 0.45)
        translucent = tree.nodes.new("ShaderNodeBsdfTranslucent")
        translucent.inputs["Color"].default_value = rgba(color)
        mix_surface(tree, 0.25, shader, translucent)
        leaves.append(leaf)
    stem = surface("Ivy stems and petioles", "4e5935", 0.62)[0]
    rng = Random(68)
    offsets = ((0.087, 0.103, -0.195), (-0.032, 0.121, -0.145),
               (0.122, 0.065, -0.116), (-0.068, 0.045, 0.072),
               (0.052, -0.029, 0.082), (-0.028, 0.039, 0.108))
    for dx, dy, dz in offsets:
        path = [Vector((x + dx * t + 0.010 * sin(tau * t),
                        y + dy * t + 0.012 * sin(pi * t),
                        z + dz * t * t + 0.059 * sin(pi * t)))
                for t in (i / 24 for i in range(25))]
        parts.tube("Trailing ivy vine", path, 0.0014, stem, normal=(0, 1, 0), segments=8)
        for j in range(5, 25, 3):
            side = (-1) ** j
            base = path[j] + Vector((side * rng.uniform(0.011, 0.023), 0.011, -0.006))
            parts.tube("Ivy leaf stalk", (path[j], base), 0.00065, stem, segments=6)
            length = rng.uniform(0.026, 0.053) * (1 - 0.18 * j / 24)
            midrib = Vector((side * rng.uniform(0.45, 0.94), rng.uniform(0.12, 0.58),
                             rng.uniform(-0.88, -0.31))).normalized()
            cross = midrib.cross(Vector((0, 1, rng.uniform(-0.5, 0.7)))).normalized()
            outline = ((0, 0), (0.15, 0.31), (0.42, 0.40), (0.34, 0.16), (0.62, 0.21),
                       (1, 0), (0.61, -0.23), (0.34, -0.16), (0.43, -0.41), (0.14, -0.30))
            vertices = [base + length * (u * midrib + v * cross) for u, v in outline]
            vertices.append(base + length * (0.34 * midrib + Vector((0, 0.09, 0.07))))
            faces = [(i, (i + 1) % len(outline), len(outline)) for i in range(len(outline))]
            uvs = [projected_uv([vertices[k] for k in face], (0, 2), (0.06, 0.06))
                   for face in faces]
            parts.mesh("Pointed lobed ivy leaf", vertices, faces, uvs, rng.choice(leaves),
                       smooth=True)


def back_counter_tools(parts, m):
    z = 1.103
    x, y = 1.15, -0.606
    parts.lathe("Aged brass double-sided pub jigger", (x, y, z),
                ((0.023, 0), (0.024, 0.003), (0.017, 0.032), (0.016, 0.036),
                 (0.019, 0.043), (0.025, 0.074), (0.026, 0.077), (0.024, 0.078),
                 (0.023, 0.075), (0.016, 0.047), (0.013, 0.042), (0.004, 0.040)),
                m["brass"])
    parts.lathe("Turned oak muddler", (0.879, -0.601, z + 0.014),
                ((0.014, 0), (0.015, 0.002), (0.015, 0.023), (0.010, 0.053),
                 (0.0085, 0.087), (0.0105, 0.149), (0.009, 0.169), (0.006, 0.174)),
                m["handle"], axis=(0.97, 0.24, 0), segments=40)


@dataclass(frozen=True)
class Package:
    name: str
    artwork: str
    stock: str
    glass: str = "amber"
    height: float = 0.223
    radius: float = 0.031
    crop: tuple[float, float, float, float] | None = None


RESERVA = Package("1906 Reserva Especial", "1906.png", "e9c98e", height=0.226)
ESTRELLA = Package("Estrella Galicia", "estrella-label.png", "efe4cd", height=0.225,
                   crop=(0.264 / 1.548, 0.268 / 1.548, 1 / 1.548, 1 / 1.548))
STELLA = Package("Stella Artois", "stella-label.png", "eee3ca", "green", 0.236, 0.030)
TURIA = Package("Turia Märzen", "turia-label.png", "d2af7a", height=0.214)
CANS = (
    Package("Electric Eye 440 ml", "electric.jpg", "23676b", height=0.151, radius=0.033),
    Package("Camden Hells 440 ml", "hells.png", "bf222a", height=0.151, radius=0.033),
    Package("Camden Pale 440 ml", "pale.png", "179e86", height=0.151, radius=0.033),
    Package("Flight Mode 440 ml", "flight-mode-tap.jpg", "2b4c96", height=0.151, radius=0.033,
            crop=TAP_BADGES[-1].crop),
)


@cache
def package_stock(package):
    material, tree, shader = surface(package.name + " packaging", package.stock, 0.46)
    if package not in CANS:
        paper_finish(tree, shader)
    return material


@cache
def package_artwork(package, aspect):
    return print_material(package.name + " artwork", package.artwork, package.stock,
                          crop=package.crop, coverage=(0.91, 0.88), face_aspect=aspect,
                          paper=package not in CANS)


def wrap_label(parts, name, origin, radius, bottom, height, angle, half_arc, material, *, parent=None):
    steps = 64
    vertices, faces, uvs = [], [], []
    for z in (bottom, bottom + height):
        for i in range(steps + 1):
            theta = angle + half_arc * (2 * i / steps - 1)
            vertices.append((radius * cos(theta), radius * sin(theta), z))
    for i in range(steps):
        count = steps + 1
        faces.append((i, i + 1, i + 1 + count, i + count))
        u0, u1 = i / steps, (i + 1) / steps
        uvs.append(((u0, 0), (u1, 0), (u1, 1), (u0, 1)))
    parts.mesh(name, vertices, faces, uvs, material, origin, parent=parent, smooth=True)


def beer_bottle(parts, m, package, position, angle=pi / 2, branded=True):
    r, h = package.radius, package.height
    bottle = parts.empty(package.name + " bottle assembly", position, size=0.008)
    tilt = radians(0.1 + 0.2 * abs(sin(position[0] * 17 + position[2] * 8)))
    bottle.rotation_euler = (tilt * cos(angle), tilt * sin(angle), 0)
    origin = (0, 0, 0)
    profile = ((0.66, 0.007), (0.79, 0.002), (0.90, 0), (0.96, 0.003),
               (0.99, 0.007), (1, 0.013), (1, 0.106), (0.99, 0.120),
               (0.94, 0.131), (0.84, 0.141), (0.67, 0.154), (0.55, 0.165),
               (0.46, 0.178), (0.42, h - 0.021), (0.42, h - 0.010),
               (0.49, h - 0.008), (0.49, h - 0.004), (0.44, h - 0.003),
               (0.35, h - 0.004), (0.33, h - 0.010), (0.33, h - 0.025),
               (0.37, 0.175), (0.45, 0.162), (0.57, 0.150), (0.78, 0.134),
               (0.89, 0.118), (0.91, 0.016), (0.78, 0.012), (0.60, 0.014))
    parts.lathe(package.name + " bottle glass", origin, [(r * q, z) for q, z in profile],
                m[package.glass], segments=64, parent=bottle)
    fill = ((r * 0.80, 0.015), (r * 0.89, 0.021), (r * 0.89, 0.116), (r * 0.83, 0.129),
            (r * 0.74, 0.137), (r * 0.70, 0.1385), (r * 0.63, 0.137))
    parts.lathe("Beer fill and meniscus", origin, fill, m["liquid"], segments=48, parent=bottle)
    parts.lathe("Fluted metal crown", origin,
                ((0.0148, h - 0.0100), (0.0157, h - 0.0088), (0.0152, h - 0.0030),
                 (0.0140, h - 0.0013), (0.0122, h - 0.0005)),
                m["crown"], segments=84, flutes=(21, 0.00052, "rib"), parent=bottle)
    parts.lathe(package.name + " neck band", origin,
                ((r * 0.424, h - 0.037), (r * 0.426, h - 0.035),
                 (r * 0.426, h - 0.017)), package_stock(package), segments=48, parent=bottle)
    label_h = 0.062 if package == STELLA else 0.065
    half_arc = 1.12
    # Nearly a full wrap of paper sits under the front-facing artwork.
    wrap_label(parts, package.name + " paper wrap", origin, r + 0.00022, 0.031,
               label_h, angle, pi * 0.97, package_stock(package), parent=bottle)
    if branded:
        aspect = 2 * (r + 0.00045) * half_arc / label_h
        wrap_label(parts, package.name + " front label", origin, r + 0.00045, 0.03125,
                   label_h - 0.0005, angle, half_arc, package_artwork(package, aspect), parent=bottle)


def beer_can(parts, m, package, position, angle=pi / 2):
    r, h = package.radius, package.height
    profile = ((0.0235, 0.004), (0.0247, 0.001), (0.0271, 0),
               (0.0286, 0.001), (0.0302, 0.004), (0.0320, 0.008),
               (r, 0.015), (r, h - 0.018), (0.032, h - 0.013),
               (0.0293, h - 0.009), (0.0279, h - 0.005), (0.0279, h - 0.002),
               (0.0270, h), (0.0256, h), (0.0250, h - 0.0015), (0.0246, h - 0.0038))
    parts.lathe("Drawn aluminium 440 ml can", position, profile, m["silver"], segments=72)
    parts.lathe(package.name + " coloured wrap", position,
                ((r - 0.0004, 0.012), (r + 0.0002, 0.016), (r + 0.0002, h - 0.019)),
                package_stock(package), segments=72, loop_profile=True)
    front_h = 0.091
    half_arc = 1.24
    art = package_artwork(package, 2 * r * half_arc / front_h)
    wrap_label(parts, package.name + " can print", position, r + 0.00041, 0.036, front_h,
               angle, half_arc, art)
    x, y, z = position
    tab_angle = angle - pi / 2
    tab = [(x + 0.0053 * cos(t) * cos(tab_angle) - 0.010 * sin(t) * sin(tab_angle),
            y + 0.0053 * cos(t) * sin(tab_angle) + 0.010 * sin(t) * cos(tab_angle),
            z + h - 0.0021) for t in (tau * i / 36 for i in range(37))]
    parts.tube("Aluminium pull ring", tab, 0.00125, m["silver"], normal=(0, 0, 1), segments=10)
    parts.cylinder("Pull-tab rivet", (x, y, z + h - 0.004), (x, y, z + h - 0.0005),
                   0.0027, m["silver"], size=0.0008, segments=20)


def case_shell(parts, m, x0, x1, front, back, low, high, shelves, *, fan=True):
    width, depth, height = x1 - x0, front - back, high - low
    x, y, z = (x0 + x1) / 2, (front + back) / 2, (low + high) / 2
    parts.box("Charcoal cooler inner rear panel", (x, back + 0.017, z),
              (width - 0.058, 0.026, height - 0.046), m["liner"], 0.004)
    for side in (x0 + 0.020, x1 - 0.020):
        parts.box("Powder-coated cooler side return", (side, y, z), (0.040, depth, height),
                  m["cooler"], 0.005)
        parts.box("Cooler raised outer jamb", (side, front - 0.018, z),
                  (0.042, 0.045, height - 0.004), m["cooler"], 0.005)
    parts.box("Cooler head", (x, y, high - 0.024), (width - 0.080, depth, 0.048),
              m["cooler"], 0.004)
    parts.box("Cooler sill", (x, y, low + 0.025), (width - 0.080, depth, 0.050),
              m["cooler"], 0.004)
    parts.box("Cooler meeting stile", (x, front - 0.029, z + 0.004),
              (0.021, 0.035, height - 0.098), m["cooler"], 0.003)
    parts.box("Shadow inside compressor intake", (x, front - 0.018, low + 0.027),
              (width - 0.130, 0.016, 0.031), m["void"], 0.002)
    fins = [((x0 + 0.084 + i * (width - 0.168) / 76, front - 0.008, low + 0.027),
             (0.006, 0.011, 0.025)) for i in range(77)]
    parts.boxes("Stamped cooler compressor vent fins", fins, m["cooler"], 0.0011)
    for shelf in shelves:
        parts.box("Clear tempered display shelf", (x, y - 0.018, shelf - 0.003),
                  (width - 0.095, depth - 0.145, 0.006), m["glass"], 0.0011)
        parts.box("Brushed stainless shelf edge", (x, front - 0.086, shelf - 0.004),
                  (width - 0.092, 0.018, 0.014), m["steel"], 0.0028)
        for side in (x0 + 0.055, x1 - 0.055):
            parts.box("Stainless display shelf brackets", (side, y - 0.026, shelf - 0.010),
                      (0.030, depth - 0.11, 0.016), m["steel"], 0.002)
    for side in (x0 + width / 4, x1 - width / 4):
        parts.box("Cooler top light recess shield", (side, front - 0.054, high - 0.053),
                  (width / 2 - 0.053, 0.023, 0.037), m["cooler"], 0.003)
        parts.box("Visible cooler opal LED rail", (side, front - 0.082, high - 0.063),
                  (width / 2 - 0.091, 0.016, 0.013), m["cooler_diffuser"], 0.001)
    strip = parts.area("5200K cooler top wash", (x, front - 0.107, high - 0.071),
                       (x, back + 0.23, high - 0.51), 23 if fan else 17, 5200,
                       width - 0.178, 0.018, 88)
    # A warm correction gel keeps the white LED crisp under the scene's 3800 K balance.
    strip.data.color = (1, 0.83, 0.37)
    if fan:
        # The oak reveal catches a separate warm reflection along the door edges.
        parts.area("Warm spill along the cooler oak reveal", (x, front + 0.105, high + 0.020),
                   (x, front + 0.095, low), 9.5, 2850, width + 0.045, 0.025, 58)
        fx, fz = x + 0.21, high - 0.128
        parts.cylinder("Pressed evaporator grille frame", (fx, back + 0.030, fz),
                       (fx, back + 0.038, fz), 0.071, m["liner"])
        parts.cylinder("Evaporator fan cavity", (fx, back + 0.038, fz),
                       (fx, back + 0.039, fz), 0.064, m["void"], size=0.0002)
        for r in (0.022, 0.039, 0.055, 0.063):
            ring = [(fx + r * cos(t), back + 0.045, fz + r * sin(t))
                    for t in (tau * i / 64 for i in range(65))]
            parts.tube("Concentric stainless wire fan guard", ring, 0.0016, m["steel"],
                       segments=10)
        for axis in ((1, 0), (0, 1)):
            dx, dz = axis[0] * 0.065, axis[1] * 0.065
            parts.cylinder("Cross-wire fan guard", (fx - dx, back + 0.047, fz - dz),
                           (fx + dx, back + 0.047, fz + dz), 0.0017, m["steel"], segments=12)
        parts.cylinder("Evaporator hub", (fx, back + 0.040, fz), (fx, back + 0.048, fz),
                       0.014, m["liner"])


def cooler_door(parts, m, name, hinge_x, front, z, width, height, inward):
    # The complete leaf is in hinge-local space, including seals, pane and pull.
    pivot = parts.empty(name, (hinge_x, front, z), size=0.041)
    stile, rail = 0.034, 0.036
    cx = inward * width / 2
    frames = [((inward * offset, 0.001, 0), (stile, 0.035, height))
              for offset in (stile / 2, width - stile / 2)]
    frames += [((cx, 0.001, sign * (height - rail) / 2),
                (width - 2 * stile, 0.035, rail)) for sign in (-1, 1)]
    parts.boxes("Beveled matte black door stiles and rails", frames, m["cooler"], 0.0035,
                parent=pivot, repeat=(0.42, 0.42))
    pane_w, pane_h = width - 2 * stile, height - 2 * rail
    seals = [((cx + sign * (pane_w - 0.005) / 2, -0.006, 0),
              (0.009, 0.013, pane_h)) for sign in (-1, 1)]
    seals += [((cx, -0.006, sign * (pane_h - 0.005) / 2), (pane_w, 0.013, 0.009))
              for sign in (-1, 1)]
    parts.boxes("Soft beveled glass retaining seals", seals, m["gasket"], 0.0019, parent=pivot)
    parts.box("Crystal-clear 4 mm cooler glass", (cx, -0.002, 0), (pane_w, 0.004, pane_h),
              m["door_glass"], 0.0007, parent=pivot)
    hx = inward * (width - 0.018)
    pull = [(hx, 0.020, -0.168), (hx, 0.039, -0.168), (hx, 0.057, -0.163),
            (hx, 0.067, -0.152), (hx, 0.068, -0.133), (hx, 0.068, 0.138),
            (hx, 0.066, 0.153), (hx, 0.056, 0.166), (hx, 0.040, 0.172), (hx, 0.020, 0.172)]
    parts.tube("Integrated black tubular door pull", pull, 0.0088, m["cooler"],
               normal=(1, 0, 0), segments=32, parent=pivot)
    for hz in (-height / 2 + 0.019, height / 2 - 0.019):
        parts.cylinder("Door hinge knuckle", (0, 0, hz - 0.016), (0, 0, hz + 0.016),
                       0.0098, m["cooler"], parent=pivot)
        parts.cylinder("Bright hinge pin", (hinge_x, front, z + hz - 0.021),
                       (hinge_x, front, z + hz + 0.021), 0.0057, m["steel"], size=0.001)
    return pivot


def bottle_coolers(scene, m):
    parts = Assembly(scene, "05 | Recessed bottle coolers")
    x0, x1 = COOLER_X
    low, high = COOLER_Z
    case_shell(parts, m, x0, x1, COOLER_Y, -1.10, low, high, SHELVES)
    door_z = (low + high) / 2 + 0.015
    door_y = COOLER_Y + 0.006
    center = (x0 + x1) / 2
    leaf_width = (x1 - x0) / 2 - 0.026
    leaf_height = high - low - 0.100
    door_l = cooler_door(parts, m, "CoolerDoor_L", x1 - 0.020, door_y, door_z,
                         leaf_width, leaf_height, -1)
    door_r = cooler_door(parts, m, "CoolerDoor_R", x0 + 0.020, door_y, door_z,
                         leaf_width, leaf_height, 1)
    lower_low, lower_high = 0.125, low - 0.055
    lower_shelves = (0.293, lower_high - 0.268)
    case_shell(parts, m, x0, x1, COOLER_Y - 0.013, -1.10,
               lower_low, lower_high, lower_shelves, fan=False)
    for name, x, direction in (("left", x1 - 0.020, -1), ("right", x0 + 0.020, 1)):
        cooler_door(parts, m, "Lower cooler " + name, x, door_y - 0.014,
                    (lower_low + lower_high) / 2 + 0.014,
                    leaf_width, lower_high - lower_low - 0.102, direction)

    inventory = Assembly(scene, "06 | Cooler background stock")
    preview = Assembly(scene, "06b | Gate 2 removable cooler drinks")
    rng = Random(186)
    front_rows = (
        (CANS[0], CANS[1], CANS[2], CANS[3], TURIA, ESTRELLA),
        (RESERVA, ESTRELLA, STELLA, TURIA, RESERVA, STELLA),
    )
    for row, (z, stock) in enumerate(zip(SHELVES, front_rows)):
        for j, package in enumerate(stock):
            x = center + (2.5 - j) * 0.177
            position = (x, -0.725 + rng.uniform(-0.013, 0.013), z)
            inventory.empty(f"CoolerSlot_{row * 6 + j}", position)
            angle = pi / 2 + rng.uniform(-0.145, 0.145)
            if package in CANS:
                beer_can(preview, m, package, position, angle)
            else:
                beer_bottle(preview, m, package, position, angle)
        for offset, package in ((-0.478, ESTRELLA), (-0.234, STELLA),
                                (0.214, RESERVA), (0.466, STELLA)):
            beer_bottle(inventory, m, package, (center + offset, -0.903, z),
                        pi / 2 + rng.uniform(-0.24, 0.24))

    rack_rng = Random(535)
    rear_offsets = (
        (-0.575, -0.362, -0.108, 0.050, 0.340),
        tuple((j - 4) * 0.127 - 0.031 for j in range(9)),
    )
    for row, z in enumerate(SHELVES):
        for offset, package in ((-0.552, RESERVA), (0.552, STELLA)):
            beer_bottle(inventory, m, package, (center + offset, -0.751, z),
                        pi / 2 + rack_rng.uniform(-0.12, 0.12))
        for depth, (row_y, offsets) in enumerate(zip((-0.903, -0.993), rear_offsets)):
            for j, offset in enumerate(offsets):
                package = (STELLA, RESERVA, ESTRELLA, TURIA)[(j + row + 2 * depth) % 4]
                position = (center + offset + rack_rng.uniform(-0.008, 0.008),
                            row_y + rack_rng.uniform(-0.009, 0.009), z)
                beer_bottle(inventory, m, package, position,
                            pi / 2 + rack_rng.uniform(-0.23, 0.23), branded=depth == 0)

    for z in lower_shelves:
        for j, package in enumerate((STELLA, RESERVA, ESTRELLA, TURIA, STELLA, RESERVA,
                                      ESTRELLA, STELLA)):
            beer_bottle(inventory, m, package, (center + (j - 3.5) * 0.142, -0.725, z),
                        pi / 2 + rng.uniform(-0.19, 0.19))
            beer_bottle(inventory, m, package, (center + (j - 3.32) * 0.142, -0.931, z),
                        pi / 2 + rack_rng.uniform(-0.19, 0.19), branded=False)
    return door_l, door_r


def tulip(parts, glass, position, *, inverted=False, tilt=0):
    profile = ((0.023, 0.004), (0.026, 0.001), (0.029, 0.002), (0.030, 0.006),
               (0.030, 0.017), (0.031, 0.034), (0.034, 0.061), (0.039, 0.090),
               (0.043, 0.119), (0.043, 0.137), (0.041, 0.154), (0.040, 0.158),
               (0.0385, 0.1585), (0.0376, 0.157), (0.039, 0.136), (0.0405, 0.120),
               (0.037, 0.093), (0.031, 0.055), (0.027, 0.025), (0.025, 0.014),
               (0.020, 0.010))
    if inverted:
        position = (*position[:2], position[2] + 0.1585)
    axis = (sin(tilt), 0, -cos(tilt) if inverted else cos(tilt))
    parts.lathe("Inverted tulip pint glass" if inverted else "Tulip pint glass",
                position, profile, glass, segments=64, axis=axis)


def dimpled_mug(parts, glass, position, angle):
    profile = [(0.030, 0.003), (0.036, 0), (0.040, 0.004), (0.042, 0.011)]
    profile += [(0.043 + 0.0018 * sin(pi * j / 52), 0.013 + j * 0.0016)
                for j in range(53)]
    profile += [(0.043, 0.103), (0.0423, 0.105), (0.0393, 0.105), (0.038, 0.102),
                (0.039, 0.082), (0.039, 0.050), (0.0388, 0.022), (0.036, 0.013),
                (0.025, 0.009)]
    parts.lathe("Pressed dimpled pint mug", position, profile, glass, segments=96,
                flutes=(12, 0.0024, "dimple"))
    x, y, z = position
    loop = [(0.037, 0.087), (0.048, 0.089), (0.061, 0.085), (0.069, 0.075),
            (0.072, 0.062), (0.070, 0.049), (0.062, 0.037), (0.049, 0.030),
            (0.038, 0.029)]
    points = [(x + r * cos(angle), y + r * sin(angle), z + h) for r, h in loop]
    parts.tube("Clear mug handle", points, 0.0061, glass,
               normal=(-sin(angle), cos(angle), 0), segments=16)


@dataclass(frozen=True)
class Spirit:
    name: str
    kind: str
    width: float
    height: float
    shoulder: tuple[tuple[float, float], ...]
    neck: float
    glass: str
    fill: str
    paper: str
    ink: str
    cap: str


SPIRITS = (
    Spirit("MORROW", "SINGLE MALT", 0.085, 0.234,
           ((1, 0.50), (0.99, 0.62), (0.88, 0.68), (0.45, 0.73)),
           0.015, "spirit_amber", "spirit", "navy", "ivory", "gasket"),
    Spirit("FENWICK", "LONDON DRY", 0.091, 0.259,
           ((1, 0.56), (1, 0.67), (0.94, 0.71), (0.47, 0.74)),
           0.015, "emerald", "drinkware", "ivory", "olive", "crown"),
    Spirit("ROSSELLO", "APERITIVO", 0.066, 0.265,
           ((1, 0.57), (0.96, 0.63), (0.74, 0.71), (0.50, 0.77)),
           0.013, "drinkware", "aperitif", "burgundy", "ivory", "burgundy"),
    Spirit("ALDER", "AGED BRANDY", 0.103, 0.182,
           ((1, 0.47), (0.99, 0.62), (0.87, 0.72), (0.62, 0.77)),
           0.017, "drinkware", "spirit", "ochre", "cord", "crown"),
    Spirit("OLD QUAY", "DARK RUM", 0.074, 0.218,
           ((1, 0.53), (0.99, 0.61), (0.83, 0.73), (0.48, 0.80)),
           0.013, "spirit_amber", "liquid", "olive", "ochre", "gasket"),
)


def spirit_bottle(parts, m, position, spirit, angle):
    r, h, neck = spirit.width / 2, spirit.height, spirit.neck
    shoulders = tuple((width * r, height * h) for width, height in spirit.shoulder)
    neck_base = shoulders[-1][1] + h * 0.03
    profile = ((r * 0.76, 0.006), (r * 0.89, 0), (r * 0.96, 0.003), (r, 0.012),
               *shoulders, (neck, neck_base), (neck, h * 0.918),
               (neck * 1.16, h * 0.927), (neck * 1.16, h * 0.961),
               (neck * 0.80, h * 0.961), (neck * 0.78, neck_base),
               *((radius * 0.91, z - 0.003) for radius, z in reversed(shoulders)),
               (r * 0.91, 0.016), (r * 0.73, 0.013))
    parts.lathe(spirit.name + " spirit glass", position, profile, m[spirit.glass])
    parts.lathe(spirit.name + " fill", position,
                ((r * 0.81, 0.014), (r * 0.91, 0.017), (r * 0.91, h * 0.46),
                 (r * 0.87, h * 0.463)), m[spirit.fill], segments=48)
    parts.lathe(spirit.name + " capsule", position,
                ((neck * 1.15, h * 0.925), (neck * 1.24, h * 0.935),
                 (neck * 1.24, h * 0.98), (neck * 1.10, h)), m[spirit.cap], segments=48)
    half_arc = 0.91 + 2.6 * r
    bottom, top = h * 0.135, h * 0.444
    wrap_label(parts, spirit.name + " printed paper label", position,
               r + 0.00065, bottom, top - bottom, angle, half_arc, m[spirit.paper])
    for band, z in enumerate((bottom + 0.0028, top - 0.0045)):
        wrap_label(parts, spirit.name + f" foil rule {band}", position,
                   r + 0.0009, z, 0.0015, angle, half_arc * 0.91, m["gold_leaf"])
    x, y, z = position
    label_radius = r + 0.0011
    for body, offset, size in ((spirit.name, 0.274, 0.0115), (spirit.kind, 0.194, 0.0067)):
        serif_lettering(parts, spirit.name + " label type", body,
                        (x + label_radius * cos(angle), y + label_radius * sin(angle),
                         z + h * offset), size, m[spirit.ink], angle=angle)


def display_stock(parts, m, edges, shelves, rng):
    for row, (z, contents) in enumerate(zip(DISPLAY_SHELVES, shelves)):
        for bay, (x0, x1, style) in enumerate(zip(edges, edges[1:], contents)):
            count = round((x1 - x0 - 0.13) / (0.119 if style == "tulip" else 0.138))
            for j in range(count):
                cluster = (j + row + bay) % 4
                slot_x = x0 + (j + 0.5) * (x1 - x0 - 0.12) / count + 0.06
                x = slot_x + (0.016, -0.013, -0.010, 0.011)[cluster] + rng.uniform(-0.003, 0.003)
                y = (-0.768, -0.838, -0.791, -0.814)[cluster] + rng.uniform(-0.007, 0.007)
                position = (x, y, z)
                turn = radians(rng.choice((-1, 1)) * rng.uniform(4, 10))
                if style == "tulip":
                    tulip(parts, m["drinkware"], position, tilt=radians(0.2 * sin(j + row)))
                    if row < 3 and cluster != 2:
                        rear_x = slot_x + 0.023 + 0.008 * cos(j + row)
                        tulip(parts, m["drinkware"], (rear_x, -0.949 - 0.016 * sin(j), z),
                              inverted=cluster == 1, tilt=radians(0.18 * cos(j)))
                elif style == "mug":
                    dimpled_mug(parts, m["drinkware"], position, turn - 0.31 * cluster)
                else:
                    index = (j + row * 2 + bay) % len(SPIRITS)
                    spirit_bottle(parts, m, position, SPIRITS[index], pi / 2 + turn)


def practical_lights(scene, m):
    parts = Assembly(scene, "08 | Recessed downlights and lighting")
    bezel = ((0.041, 0.007), (0.041, 0.003), (0.043, 0.001),
             (0.046, 0), (0.053, 0), (0.056, 0.002),
             (0.057, 0.005), (0.056, 0.011), (0.041, 0.011))
    for x, y, watts in ((0.36, 0.24, 44), (1.35, -0.105, 41)):
        parts.lathe("Flush dark brass downlight bezel", (x, y, 2.643),
                    bezel, m["downlight_brass"], loop_profile=True)
        parts.cylinder("Recessed downlight aperture", (x, y, 2.648), (x, y, 2.654),
                       0.042, m["void"], size=0.001)
        parts.area("2400K recessed ceiling pool", (x, y, 2.55), (x, y + 0.06, BAR_TOP),
                   watts, 2400, 0.32, 0.32, 72)
    parts.area("Raking light along the oak apron", (2.40, 1.38, 0.82), (-0.50, 0.52, 0.37),
               13, 4475, 0.29, 0.37, 93)
    parts.area("Raking brass and oak reflection", (-1.71, -0.18, 2.32), (TAP_CENTER, 0.26, 1.17),
               9, 3500, 0.18, 0.67, 78)
    parts.area("Ceiling bounce above the bar aisle", (0.46, 1.75, 2.00), (0.55, 1.39, 2.64),
               8, 4300, 0.44, 0.28, 86)
    parts.area("Warm accent on gilded frieze", (-0.04, 0.29, 2.60),
               (0.385, -0.501, 2.484), 5.5, 3000, 0.44, 0.12, 57)


def camera(parts, name, location, target, focal_length, focus, f_stop):
    data = bpy.data.cameras.new(name)
    data.sensor_width = 36
    data.sensor_fit = "HORIZONTAL"
    data.lens = focal_length
    data.clip_start = 0.025
    data.dof.use_dof = True
    data.dof.focus_distance = (Vector(focus) - Vector(location)).length
    data.dof.aperture_fstop = f_stop
    data.dof.aperture_blades = 7
    obj = parts.object(name, data, location)
    aim(obj, target)
    obj["look_at"] = tuple(target)
    return obj


def build_scene(*, web_geometry=False):
    scene = bpy.context.scene
    scene["web_geometry"] = web_geometry
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.length_unit = "METERS"
    scene.unit_settings.scale_length = 1
    materials = pub_materials()
    board = architecture(scene, materials)
    foreground(scene, materials)
    tap_bridge(scene, materials)
    gantry = back_bar(scene, materials)
    assert_chalkboard_clear(board, gantry)
    doors = bottle_coolers(scene, materials)
    practical_lights(scene, materials)
    counter_details(scene, materials)
    pub_stool(scene, materials)
    left_wall_details(scene, materials)
    cameras = Assembly(scene, "09 | Look-dev cameras")
    cooler_center = sum(COOLER_X) / 2
    shots = {
        "overview": camera(cameras, "Three-quarter overview", (2.54, 3.24, 1.60),
                           (-0.20, -0.59, 1.24), 23, (0.20, -0.22, 1.40), 5.6),
        "tap_line": camera(cameras, "Tap bridge detail", (TAP_CENTER + 0.35, 2.16, 1.47),
                           (TAP_CENTER + 0.015, 0.234, 1.357), 42,
                           (TAP_CENTER, 0.28, 1.48), 3.5),
        "cooler_open": camera(cameras, "Open cooler straight on", (cooler_center, 1.65, 1.76),
                              (cooler_center, -0.83, 1.718), 35,
                              (cooler_center, -0.73, 1.66), 4.0),
    }
    scene.camera = shots["overview"]
    return scene, shots, doors


def configure_render(scene):
    scene.render.engine = "CYCLES"
    cycles = scene.cycles
    cycles.device = "CPU"
    cycles.samples = 256
    cycles.use_adaptive_sampling = True
    cycles.adaptive_threshold = 0.01
    cycles.adaptive_min_samples = 48
    cycles.use_denoising = True
    cycles.denoiser = "OPENIMAGEDENOISE"
    cycles.denoising_prefilter = "ACCURATE"
    cycles.denoising_quality = "HIGH"
    cycles.max_bounces = 12
    cycles.diffuse_bounces = 4
    cycles.glossy_bounces = 6
    cycles.transmission_bounces = 10
    cycles.transparent_max_bounces = 12
    cycles.sample_clamp_indirect = 30
    cycles.blur_glossy = 0.30

    settings = scene.render
    settings.resolution_x = 1600
    settings.resolution_y = 900
    settings.resolution_percentage = 100
    settings.film_transparent = False
    settings.image_settings.file_format = "PNG"
    settings.image_settings.color_mode = "RGB"
    settings.image_settings.color_depth = "16"
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Base Contrast"
    scene.view_settings.use_white_balance = True
    scene.view_settings.white_balance_temperature = 3800
    scene.view_settings.exposure = 0.20

    world = bpy.data.worlds.new("Warm bar HDRI")
    if world.node_tree is None:
        world.use_nodes = True
    scene.world = world
    tree = world.node_tree
    background = next(node for node in tree.nodes if node.type == "BACKGROUND")
    background.inputs["Strength"].default_value = 0.33
    hdr = HERE / "assets" / "hdri" / "warm_bar_2k.hdr"
    if not hdr.is_file() or not hdr.stat().st_size:
        hdr = hdr.with_name("warm_bar_1k.hdr")
    environment = tree.nodes.new("ShaderNodeTexEnvironment")
    environment.image = load_image(hdr)
    tree.links.new(environment.outputs["Color"], background.inputs["Color"])


def render_previews(scene, shots, doors):
    RENDERS.mkdir(parents=True, exist_ok=True)
    for name, shot in shots.items():
        opening = radians(105) if name == "cooler_open" else 0
        doors[0].rotation_euler.z = -opening
        doors[1].rotation_euler.z = opening
        scene.camera = shot
        scene.render.filepath = str(RENDERS / f"{name}.png")
        print(f"Gate 2: rendering {name} with {scene.cycles.device}", flush=True)
        result = bpy.ops.render.render(write_still=True)
        if "FINISHED" not in result:
            raise RuntimeError(f"Preview render {name} did not finish: {result}")
    for door in doors:
        door.rotation_euler.z = 0
    scene.camera = shots["overview"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("preview",), help="Render the three Gate 2 stills")
    parser.add_argument("--save-blend", type=Path, metavar="PATH",
                        help="Save a packed, editable .blend file with the cooler closed")
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else [])
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene, shots, doors = build_scene()
    configure_render(scene)
    if args.save_blend:
        path = args.save_blend.resolve()
        path.parent.mkdir(parents=True, exist_ok=True)
        scene.render.filepath = str(RENDERS / "overview.png")
        bpy.ops.file.pack_all()
        preferences = bpy.context.preferences.filepaths
        preview_type = preferences.file_preview_type
        try:
            preferences.file_preview_type = "NONE"
            bpy.ops.wm.save_as_mainfile(filepath=str(path))
        finally:
            preferences.file_preview_type = preview_type
    if args.mode == "preview" or args.save_blend is None:
        render_previews(scene, shots, doors)


if __name__ == "__main__":
    main()
