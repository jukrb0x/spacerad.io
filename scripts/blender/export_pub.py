"""Bake and export the pub offline with Blender 5.x.

blender -b --python-exit-code 1 --python scripts/blender/export_pub.py -- --stage all

The material stage uses local cwebp and the project's installed Node packages.
Run node scripts/blender/inspect_pub.mjs public/pub to check the finished files.
"""

import argparse
from collections import defaultdict
import ctypes
import json
from math import atan, degrees, pi, radians
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

import bpy
from mathutils import Vector
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_pub as pub


LIGHT_UV = "Lightmap"
SOURCE_UV = "UVMap"
FINISH_UV = "Finish"
CAMERA_ASPECT = 16 / 9
ATLAS_SIZE = 2048
ATLAS_MARGIN = 2
HERO_ATLASES = {
    "Worn lacquered oak plank bar top": 2048,
    "Oiled cabinet oak": 1536,
    "Worn oak cabinet panels": 1024,
    "Uncoated worn backbar worktop": 768,
    "Ebonised turned oak": 512,
    "Bottle-green painted oak": 768,
    "Worn stained plank floor": 1024,
    "Hand-glazed emerald metro tile": 1024,
    "Brushed brass with crevice oxide": 1536,
    "Water-spotted brushed stainless steel": 1024,
    "Matte charcoal powder-coated steel": 768,
    "Weathered painted lime plaster": 1024,
    "Smoke-aged ceiling plaster": 768,
}


def activate(objects):
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]


def pixels(image):
    data = np.empty(len(image.pixels), dtype=np.float32)
    image.pixels.foreach_get(data)
    return data.reshape(image.size[1], image.size[0], 4)


def write_hdr(path, rgb, *, mantissa_bits=8):
    """Write scene-linear RGB as Radiance RGBE, with scanlines top to bottom."""
    rgb = np.maximum(rgb, 0)
    height, width, _ = rgb.shape
    peak = np.max(rgb, axis=2)
    mantissa, exponent = np.frexp(peak)
    scale = np.divide(mantissa * 256, peak, out=np.zeros_like(peak), where=peak > 1e-32)
    rgbe = np.zeros((height, width, 4), dtype=np.uint8)
    values = rgb * scale[:, :, None]
    if mantissa_bits < 8:
        step = 2 ** (8 - mantissa_bits)
        values = np.rint(values / step) * step
    rgbe[:, :, :3] = np.clip(values, 0, 255).astype(np.uint8)
    rgbe[:, :, 3] = np.where(scale > 0, np.clip(exponent + 128, 1, 255), 0)

    with path.open("wb") as stream:
        stream.write(f"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y {height} +X {width}\n".encode())
        scanline = bytes((2, 2, width >> 8, width & 255))
        for row in rgbe[::-1]:
            stream.write(scanline)
            for channel in row.T:
                data = channel.tobytes()
                # A repetition of at least four bytes is worth a separate RLE packet.
                equal = np.flatnonzero(np.diff(channel))
                edges = np.r_[0, equal + 1, width]
                runs = np.flatnonzero(np.diff(edges) >= 4)
                pos = 0
                for start, stop in zip(edges[runs].tolist(), edges[runs + 1].tolist()):
                    while pos < start:
                        count = min(start - pos, 128)
                        stream.write(bytes((count,)) + data[pos:pos + count])
                        pos += count
                    while pos < stop:
                        count = min(stop - pos, 127)
                        stream.write(bytes((128 + count, data[pos])))
                        pos += count
                while pos < width:
                    count = min(width - pos, 128)
                    stream.write(bytes((count,)) + data[pos:pos + count])
                    pos += count


def oidn_denoise(rgb):
    """Use the CPU OIDN library bundled with Blender. Pixels remain linear HDR."""
    root = Path(bpy.utils.resource_path("LOCAL")).parent
    libraries = [*root.glob("lib/*OpenImageDenoise.dylib"), *root.glob("lib/*OpenImageDenoise.so*"),
                 *root.glob("*OpenImageDenoise.dll")]
    if not libraries:
        raise RuntimeError(f"Could not find Blender's Open Image Denoise library near {root}")
    library = ctypes.CDLL(str(libraries[0]))
    ptr, uint, boolean, size = ctypes.c_void_p, ctypes.c_int, ctypes.c_bool, ctypes.c_size_t

    def bind(name, result, *args):
        fn = getattr(library, "oidn" + name)
        fn.restype, fn.argtypes = result, args
        return fn

    new_device = bind("NewDevice", ptr, uint)
    commit_device = bind("CommitDevice", None, ptr)
    get_error = bind("GetDeviceError", uint, ptr, ctypes.POINTER(ctypes.c_char_p))
    new_filter = bind("NewFilter", ptr, ptr, ctypes.c_char_p)
    set_image = bind("SetSharedFilterImage", None, ptr, ctypes.c_char_p, ptr, uint,
                     size, size, size, size, size)
    set_bool = bind("SetFilterBool", None, ptr, ctypes.c_char_p, boolean)
    set_int = bind("SetFilterInt", None, ptr, ctypes.c_char_p, uint)
    commit_filter = bind("CommitFilter", None, ptr)
    execute = bind("ExecuteFilter", None, ptr)
    release_filter = bind("ReleaseFilter", None, ptr)
    release_device = bind("ReleaseDevice", None, ptr)

    color = np.ascontiguousarray(rgb, dtype=np.float32)
    output = np.empty_like(color)
    height, width, _ = color.shape
    device = new_device(1)  # OIDN_DEVICE_TYPE_CPU
    commit_device(device)
    denoiser = new_filter(device, b"RT")
    try:
        for label, array in ((b"color", color), (b"output", output)):
            set_image(denoiser, label, array.ctypes.data, 3, width, height, 0, 0, 0)
        set_bool(denoiser, b"hdr", True)
        set_int(denoiser, b"quality", 6)  # OIDN_QUALITY_HIGH
        commit_filter(denoiser)
        execute(denoiser)
        message = ctypes.c_char_p()
        if get_error(device, ctypes.byref(message)):
            raise RuntimeError(message.value.decode())
        return output
    finally:
        release_filter(denoiser)
        release_device(device)


def rgb_image(name, size, *, data):
    image = bpy.data.images.new(name, width=size, height=size, alpha=False, float_buffer=True)
    image.colorspace_settings.name = "Non-Color" if data else "Linear Rec.709"
    return image


def bake(scene, obj, materials, image, kind, uv, margin, *, passes=()):
    for material in materials:
        tree = material.node_tree
        target = tree.nodes.new("ShaderNodeTexImage")
        target.name = "Bake target"
        target.image = image
        tree.nodes.active = target
    activate([obj])
    try:
        result = bpy.ops.object.bake(type=kind, pass_filter=set(passes), uv_layer=uv,
                                     margin=margin, margin_type="EXTEND", use_clear=True)
        if "FINISHED" not in result:
            raise RuntimeError(f"Bake failed: {obj.name} / {kind}")
    finally:
        for material in materials:
            nodes = material.node_tree.nodes
            nodes.remove(nodes["Bake target"])


def ensure_meshes(scene):
    # These meshes are the shared topology for the atlas, Cycles and glTF.
    mesh_objects = [obj for obj in scene.objects if obj.type in {"MESH", "FONT", "CURVE"}]
    for obj in mesh_objects:
        if obj.type != "MESH":
            activate([obj])
            bpy.ops.object.convert(target="MESH")
        if obj.modifiers:
            activate([obj])
            if obj.data.users > 1:
                obj.data = obj.data.copy()
            for modifier in tuple(obj.modifiers):
                bpy.ops.object.modifier_apply(modifier=modifier.name)
        if not obj.data.uv_layers:
            obj.data.uv_layers.new(name=SOURCE_UV)
        else:
            obj.data.uv_layers[0].name = SOURCE_UV
    return mesh_objects


def proxy_mesh(objects, name, uv, *, preserve_coordinates=False):
    """Join private meshes, recording the loop ranges for scattering baked UVs."""
    copies, spans = [], []
    offset = 0
    for obj in objects:
        mesh = obj.data.copy()
        if preserve_coordinates:
            coords = mesh.attributes.new("Bake Object Position", "FLOAT_VECTOR", "POINT")
            values = np.empty(len(mesh.vertices) * 3, dtype=np.float32)
            mesh.vertices.foreach_get("co", values)
            coords.data.foreach_set("vector", values)
            seed = mesh.attributes.new("Bake Object Random", "FLOAT", "POINT")
            generator = pub.Random(obj.name)
            seed.data.foreach_set("value", np.full(len(mesh.vertices), generator.random(), np.float32))
        if uv not in mesh.uv_layers:
            mesh.uv_layers.new(name=uv, do_init=False)
        attr = mesh.attributes.new("Bake Source Loop", "INT", "CORNER")
        attr.data.foreach_set("value", np.arange(offset, offset + len(mesh.loops), dtype=np.int32))
        copy = bpy.data.objects.new(name if not copies else name + " component", mesh)
        bpy.context.scene.collection.objects.link(copy)
        copy.matrix_world = obj.matrix_world
        spans.append(slice(offset, offset + len(mesh.loops)))
        offset += len(mesh.loops)
        copies.append(copy)
    activate(copies)
    if len(copies) > 1:
        bpy.ops.object.join()
    obj = copies[0]
    if len(obj.data.loops) != offset:
        raise RuntimeError(f"Unexpected topology change while joining {name}")
    obj.data.uv_layers.active = obj.data.uv_layers[uv]
    return obj, spans


def uv_area(obj):
    mesh = obj.data
    mesh.calc_loop_triangles()
    triangles = np.empty(3 * len(mesh.loop_triangles), dtype=np.int32)
    mesh.loop_triangles.foreach_get("loops", triangles)
    uv = mesh.uv_layers.active
    coords = np.empty(2 * len(mesh.loops), dtype=np.float32)
    uv.uv.foreach_get("vector", coords)
    points = coords.reshape(-1, 2)[triangles.reshape(-1, 3)]
    a, b = points[:, 1] - points[:, 0], points[:, 2] - points[:, 0]
    return np.abs(a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0]).sum() * 0.5


def unwrap(obj, margin, *, finish=False):
    activate([obj])
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(angle_limit=radians(58 if finish else 75),
                             island_margin=0, area_weight=0.5)
    bpy.ops.uv.select_all(action="SELECT")
    shape = "CONCAVE" if finish and len(obj.data.polygons) < 24000 else "AABB"
    for spacing in (margin, margin / 2, margin / 4, margin / 8):
        bpy.ops.uv.pack_islands(rotate=True, rotate_method="CARDINAL", shape_method=shape,
                                margin_method="FRACTION", margin=spacing)
        bpy.ops.object.mode_set(mode="OBJECT")
        area = uv_area(obj)
        print(f"  Atlas UV area {area:.1%}, margin {spacing:.5f}", flush=True)
        if area >= (0.07 if finish else 0.16):
            return
        bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.object.mode_set(mode="OBJECT")
    raise RuntimeError(f"Could not pack usable UVs for {obj.name}")


def scatter_uv(proxy, objects, spans, name):
    uv = proxy.data.uv_layers[name]
    values = np.empty(len(uv.uv) * 2, dtype=np.float32)
    uv.uv.foreach_get("vector", values)
    values = values.reshape(-1, 2)
    indices = np.empty(len(uv.uv), dtype=np.int32)
    proxy.data.attributes["Bake Source Loop"].data.foreach_get("value", indices)
    ordered = np.empty_like(values)
    ordered[indices] = values
    for obj, span in zip(objects, spans):
        if name not in obj.data.uv_layers:
            if obj.data.users > 1:
                obj.data = obj.data.copy()
            obj.data.uv_layers.new(name=name, do_init=False)
        obj.data.uv_layers[name].uv.foreach_set("vector", ordered[span].ravel())


def remove_proxy(obj):
    mesh = obj.data
    bpy.data.objects.remove(obj, do_unlink=True)
    if not mesh.users:
        bpy.data.meshes.remove(mesh)


def descendants(root):
    return [obj for obj in root.children_recursive if obj.type == "MESH"]


def setup_export(scene, doors):
    preview = bpy.data.collections.get("06b | Gate 2 removable cooler drinks")
    for obj in tuple(preview.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for door in doors:
        door.rotation_euler.z = 0
        name = door.name
        door.name += "_Pivot"
        leaf = bpy.data.objects.new(name, None)
        door.users_collection[0].objects.link(leaf)
        leaf.parent = door
        for obj in tuple(door.children):
            if obj != leaf:
                obj.parent = leaf

    stock = bpy.data.collections["06 | Cooler background stock"]
    root = bpy.data.objects.new("Cooler_BackgroundStock", None)
    stock.objects.link(root)
    for obj in tuple(stock.objects):
        if obj != root and obj.parent is None and not obj.name.startswith("CoolerSlot_"):
            obj.parent = root
    bpy.context.view_layer.update()
    meshes = ensure_meshes(scene)
    dynamic = {obj for obj in meshes if obj.name.startswith("TapLens_")}
    for door in doors:
        dynamic.update(descendants(door))
    for obj in dynamic:
        obj["dynamic"] = True
    return meshes, dynamic


def linear_render(scene, path):
    scene.render.image_settings.file_format = "OPEN_EXR"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.image_settings.color_depth = "16"
    scene.render.filepath = str(path.with_suffix(".exr"))
    bpy.ops.render.render(write_still=True)
    image = bpy.data.images.load(scene.render.filepath)
    write_hdr(path, pixels(image)[:, :, :3])
    bpy.data.images.remove(image)
    Path(scene.render.filepath).unlink()


def render_environment(scene, output):
    root = pub.Assembly(scene, "Gate 3A reflection capture")
    camera = bpy.data.cameras.new("Center bar 360 reflection")
    camera.type = "PANO"
    camera.panorama_type = "EQUIRECTANGULAR"
    previous_camera = scene.camera
    scene.camera = obj = root.object(camera.name, camera, (pub.TAP_CENTER, 0.82, 1.35))
    # At u=0.5, Three's equirectangular direction is +X. Band right is Blender -Y.
    pub.aim(obj, obj.location + Vector((1, 0, 0)))
    scene.render.resolution_x, scene.render.resolution_y = 1024, 512
    scene.cycles.samples = 256
    linear_render(scene, output / "pub_env.hdr")
    scene.camera = previous_camera
    bpy.data.objects.remove(obj, do_unlink=True)
    bpy.data.collections.remove(root.collection)


def render_overview(scene):
    samples, minimum = scene.cycles.samples, scene.cycles.adaptive_min_samples
    scene.cycles.samples, scene.cycles.adaptive_min_samples = 64, 24
    scene.render.image_settings.color_depth = "8"
    pub.RENDERS.mkdir(parents=True, exist_ok=True)
    scene.render.filepath = str(pub.RENDERS / "overview_sign_check.png")
    bpy.ops.render.render(write_still=True)
    scene.cycles.samples, scene.cycles.adaptive_min_samples = samples, minimum


def lightmap_layout(meshes, dynamic):
    static = [obj for obj in meshes if obj not in dynamic and not obj.get("skip_lightmap")]
    proxy, spans = proxy_mesh(static, "Pub diffuse irradiance receiver", LIGHT_UV)
    print(f"Unwrapping {len(static)} static meshes, {len(proxy.data.polygons)} polygons", flush=True)
    unwrap(proxy, ATLAS_MARGIN / ATLAS_SIZE)
    scatter_uv(proxy, static, spans, LIGHT_UV)
    for obj in static:
        obj["lightmap"] = True
        obj["lightmapTexCoord"] = 1
    remove_proxy(proxy)
    return static


def bake_lightmap(scene, static, dynamic, output, samples, supersample):
    proxy, _ = proxy_mesh(static, "Pub diffuse irradiance receiver", LIGHT_UV)

    # A white diffuse receiver gives irradiance even on metallic and transmissive faces.
    # Original surfaces cast shadows and contribute their real materials to secondary rays.
    # Lift the receiver 1 mm so coincident original faces do not block its outgoing rays.
    world_to_local = proxy.matrix_world.to_3x3().inverted()
    normal_to_world = world_to_local.transposed()
    normals = [vertex.normal.copy() for vertex in proxy.data.vertices]
    for vertex, normal in zip(proxy.data.vertices, normals):
        vertex.co += world_to_local @ ((normal_to_world @ normal).normalized() * 0.001)
    proxy.data.update()
    bpy.context.view_layer.update()
    receiver = bpy.data.materials.new("Unit diffuse irradiance")
    receiver.use_nodes = True
    tree = receiver.node_tree
    tree.nodes.clear()
    diffuse = tree.nodes.new("ShaderNodeBsdfDiffuse")
    diffuse.inputs["Color"].default_value = (1, 1, 1, 1)
    out = tree.nodes.new("ShaderNodeOutputMaterial")
    tree.links.new(diffuse.outputs[0], out.inputs["Surface"])
    proxy.data.materials.clear()
    proxy.data.materials.append(receiver)
    proxy.data.polygons.foreach_set("material_index", np.zeros(len(proxy.data.polygons), np.int32))
    for ray in ("diffuse", "glossy", "transmission", "volume_scatter", "shadow"):
        setattr(proxy, "visible_" + ray, False)
    for obj in dynamic:
        obj.hide_render = True

    size = ATLAS_SIZE * supersample
    image = rgb_image("Pub diffuse irradiance", size, data=True)
    scene.cycles.samples = samples
    scene.cycles.adaptive_min_samples = min(32, samples)
    scene.cycles.adaptive_threshold = 0.012
    scene.cycles.use_denoising = False
    print(f"Baking diffuse direct + indirect at {size}, {samples} samples", flush=True)
    bake(scene, proxy, [receiver], image, "DIFFUSE", LIGHT_UV, ATLAS_MARGIN * supersample // 2,
         passes=("DIRECT", "INDIRECT"))
    raw = pixels(image)[:, :, :3]
    print(f"Diffuse irradiance range {np.nanmin(raw):.4g} to {np.nanmax(raw):.4g}, mean {np.nanmean(raw):.4g}",
          flush=True)
    if not np.isfinite(raw).all() or np.percentile(raw, 99) < 0.001:
        raise RuntimeError("Diffuse irradiance is empty or non-finite")
    result = oidn_denoise(raw)
    if supersample > 1:
        result = result.reshape(ATLAS_SIZE, supersample, ATLAS_SIZE, supersample, 3).mean((1, 3))
    # Cycles bakes outgoing radiance from unit white diffuse. Three's light map
    # expects irradiance and applies the Lambert 1/pi factor in its shader.
    write_hdr(output / "pub_lightmap.hdr", result * pi, mantissa_bits=6)
    bpy.data.images.remove(image)
    remove_proxy(proxy)
    for obj in dynamic:
        obj.hide_render = False

    return static


def socket_source(socket):
    if socket.is_linked:
        return socket.links[0].from_socket
    value = socket.default_value
    return value if isinstance(value, (int, float)) else tuple(value)


def set_socket(tree, value, socket):
    for link in tuple(socket.links):
        tree.links.remove(link)
    pub.connect(tree, value, socket)


def fix_source_coordinates(tree):
    uv = tree.nodes.new("ShaderNodeUVMap")
    uv.uv_map = SOURCE_UV
    sources = {
        ("TEX_COORD", "UV"): uv.outputs[0],
    }
    for node_type, output, attribute, channel in (
        ("TEX_COORD", "Object", "Bake Object Position", "Vector"),
        ("OBJECT_INFO", "Random", "Bake Object Random", "Fac"),
    ):
        node = tree.nodes.new("ShaderNodeAttribute")
        node.attribute_name = attribute
        sources[node_type, output] = node.outputs[channel]
    for link in tuple(tree.links):
        source = sources.get((link.from_node.type, link.from_socket.name))
        if source is not None:
            tree.links.new(source, link.to_socket)
    for node in tree.nodes:
        if node.type == "NORMAL_MAP":
            node.uv_map = SOURCE_UV


def shader_values(tree, shader, output):
    values = {name: socket_source(shader.inputs[name]) for name in
              ("Base Color", "Roughness", "Metallic", "Normal", "Coat Roughness")}
    source = output.inputs["Surface"].links[0].from_node
    if source.type == "MIX_SHADER":
        # The second Principled is the non-metallic oxide on brass.
        oxide = source.inputs[2].links[0].from_node
        if oxide.type == "BSDF_PRINCIPLED":
            factor = socket_source(source.inputs[0])
            for name in ("Base Color", "Roughness", "Metallic"):
                first, second = values[name], socket_source(oxide.inputs[name])
                if isinstance(first, float):
                    first = (first, first, first, 1)
                if isinstance(second, float):
                    second = (second, second, second, 1)
                blend = pub.mix_color(tree, "MIX", 0, first, second)
                set_socket(tree, factor, blend.inputs[0])
                values[name] = blend.outputs[0]
    return values


def encode_png(path, data):
    import struct
    import zlib

    def chunk(code, body):
        return struct.pack(">I", len(body)) + code + body + struct.pack(">I", zlib.crc32(code + body))

    data = np.ascontiguousarray(np.rint(np.clip(data, 0, 1) * 255).astype(np.uint8)[::-1])
    height, width, channels = data.shape
    scanlines = bytearray()
    for row in data:
        scanlines.append(1)  # PNG Sub filter
        scanlines.extend(np.diff(row, axis=0, prepend=np.zeros((1, channels), "uint8")).tobytes())
    path.write_bytes(b"\x89PNG\r\n\x1a\n" +
                     chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) +
                     chunk(b"IDAT", zlib.compress(scanlines, 4)) + chunk(b"IEND", b""))


def baked_texture(path, values, *, color=False):
    if color:
        rgb = np.maximum(values, 0)
        values = np.where(rgb < 0.0031308, rgb * 12.92, 1.055 * rgb ** (1 / 2.4) - 0.055)
    encode_png(path, values)
    webp = path.with_suffix(".webp")
    settings = ["-q", "87", "-sharp_yuv"] if color else ["-near_lossless", "80", "-q", "85"]
    subprocess.run(["cwebp", "-quiet", "-m", "5", *settings, str(path), "-o", str(webp)],
                   check=True)
    image = bpy.data.images.load(str(webp), check_existing=True)
    image.colorspace_settings.name = "sRGB" if color else "Non-Color"
    image.pack()
    return image


def make_material(original):
    material = original.copy()
    original.name += " [look-dev]"
    material.name = original.name.removesuffix(" [look-dev]")
    tree = material.node_tree
    shader = next(node for node in tree.nodes if node.type == "BSDF_PRINCIPLED")
    defaults = {}
    for socket in shader.inputs:
        if hasattr(socket, "default_value"):
            value = socket.default_value
            defaults[socket.name] = value if isinstance(value, (int, float)) else tuple(value)
    tree.nodes.clear()
    shader = tree.nodes.new("ShaderNodeBsdfPrincipled")
    for socket in shader.inputs:
        if socket.name in defaults:
            socket.default_value = defaults[socket.name]
    output = tree.nodes.new("ShaderNodeOutputMaterial")
    tree.links.new(shader.outputs[0], output.inputs["Surface"])
    return material, tree, shader


def occlusion_settings(tree, red):
    group = bpy.data.node_groups.get("glTF Material Output")
    if group is None:
        group = bpy.data.node_groups.new("glTF Material Output", "ShaderNodeTree")
        group.interface.new_socket(name="Occlusion", in_out="INPUT", socket_type="NodeSocketFloat")
    node = tree.nodes.new("ShaderNodeGroup")
    node.node_tree = group
    tree.links.new(red, node.inputs["Occlusion"])


def scalar_image(tree, image):
    node = pub.image_node(tree, image)
    node.extension = "EXTEND"
    separate = tree.nodes.new("ShaderNodeSeparateColor")
    tree.links.new(node.outputs["Color"], separate.inputs[0])
    return separate.outputs


def install_finish(material, maps):
    result, tree, shader = make_material(material)
    color = pub.image_node(tree, maps["BaseColor"])
    color.extension = "EXTEND"
    tree.links.new(color.outputs["Color"], shader.inputs["Base Color"])
    orm = scalar_image(tree, maps["ORM"])
    occlusion_settings(tree, orm["Red"])
    tree.links.new(orm["Green"], shader.inputs["Roughness"])
    tree.links.new(orm["Blue"], shader.inputs["Metallic"])
    normal_image = pub.image_node(tree, maps["Normal"])
    normal_image.extension = "EXTEND"
    normal = pub.normal_map(tree, normal_image.outputs["Color"], 1)
    tree.links.new(normal, shader.inputs["Normal"])
    if "CoatRoughness" in maps:
        coat = scalar_image(tree, maps["CoatRoughness"])
        tree.links.new(coat["Green"], shader.inputs["Coat Roughness"])
        tree.links.new(normal, shader.inputs["Coat Normal"])
    if "Anisotropy" in maps:
        aniso = pub.image_node(tree, maps["Anisotropy"])
        aniso.extension = "EXTEND"
        unpack = tree.nodes.new("ShaderNodeVectorMath")
        unpack.operation = "MULTIPLY_ADD"
        tree.links.new(aniso.outputs[0], unpack.inputs[0])
        unpack.inputs[1].default_value = (2, 2, 1)
        unpack.inputs[2].default_value = (-1, -1, 0)
        xyz = tree.nodes.new("ShaderNodeSeparateXYZ")
        tree.links.new(unpack.outputs[0], xyz.inputs[0])
        rotation = pub.math_node(tree, "ARCTAN2", xyz.outputs["Y"], xyz.outputs["X"])
        rotation = pub.math_node(tree, "ADD", rotation, 0)
        turns = pub.math_node(tree, "DIVIDE", rotation, pub.tau)
        strength = pub.math_node(tree, "MULTIPLY", xyz.outputs["Z"], 0.60)
        tangent = tree.nodes.new("ShaderNodeTangent")
        tangent.direction_type = "UV_MAP"
        tangent.uv_map = SOURCE_UV
        tree.links.new(tangent.outputs[0], shader.inputs["Tangent"])
        tree.links.new(turns, shader.inputs["Anisotropic Rotation"])
        tree.links.new(strength, shader.inputs["Anisotropic"])
    return result


def emit_bake(scene, proxy, material, target, emission, color, uv, samples):
    set_socket(material.node_tree, color, emission.inputs["Color"])
    scene.cycles.samples = samples
    bake(scene, proxy, [material], target, "EMIT", uv, 8)
    return pixels(target)[:, :, :3]


def replace_material(objects, source, result):
    for obj in objects:
        if obj.data.users > 1:
            obj.data = obj.data.copy()
        for slot in obj.material_slots:
            if slot.material == source:
                slot.material = result


def bake_brass_direction(scene, proxy, material, image, emission, metallic):
    mesh = proxy.data
    count = len(mesh.loops)

    def tangents(uv):
        mesh.calc_tangents(uvmap=uv)
        values = np.empty(count * 3, dtype=np.float32)
        mesh.loops.foreach_get("tangent", values)
        return values.reshape(-1, 3)

    original, finish = tangents(SOURCE_UV), tangents(FINISH_UV)
    signs = np.empty(count, dtype=np.float32)
    normals = np.empty(count * 3, dtype=np.float32)
    mesh.loops.foreach_get("bitangent_sign", signs)
    mesh.corner_normals.foreach_get("vector", normals)
    bitangent = np.cross(normals.reshape(-1, 3), finish) * signs[:, None]
    coords = np.stack(((original * finish).sum(1), (original * bitangent).sum(1),
                       np.ones(count, dtype=np.float32)), axis=1)
    # Brushing is an axis. Use one sign per axis to avoid cancellation at a UV seam.
    coords[coords[:, 0] < 0, :2] *= -1
    coords[:, :2] = coords[:, :2] * 0.5 + 0.5
    attr = mesh.attributes.new("Baked Brush Direction", "FLOAT_VECTOR", "CORNER")
    attr.data.foreach_set("vector", coords.ravel())
    tree = material.node_tree
    read = tree.nodes.new("ShaderNodeAttribute")
    read.attribute_name = attr.name
    xyz = tree.nodes.new("ShaderNodeSeparateXYZ")
    tree.links.new(read.outputs["Vector"], xyz.inputs[0])
    pack = tree.nodes.new("ShaderNodeCombineColor")
    tree.links.new(xyz.outputs["X"], pack.inputs["Red"])
    tree.links.new(xyz.outputs["Y"], pack.inputs["Green"])
    pub.connect(tree, metallic, pack.inputs["Blue"])
    return emit_bake(scene, proxy, material, image, emission, pack.outputs[0], FINISH_UV, 8)


def bake_finish(scene, material, objects, size, cache):
    print(f"Baking {material.name} at {size} ({len(objects)} meshes)", flush=True)
    suffix = material.name.replace(" ", "_").replace("/", "_")
    saved = cache / f"{suffix}_uv.npz"
    if saved.exists():
        with np.load(saved, allow_pickle=False) as checkpoint:
            names = checkpoint["objects"].tolist()
            if names != [obj.name for obj in objects]:
                raise RuntimeError(f"Stale material checkpoint {saved}")
            maps = {}
            for kind in checkpoint["maps"].tolist():
                image = bpy.data.images.load(str(cache / f"{suffix}_{kind}.webp"))
                image.colorspace_settings.name = "sRGB" if kind == "BaseColor" else "Non-Color"
                image.pack()
                maps[kind] = image
            finish_objects(material, objects, maps, [checkpoint[f"uv_{i}"] for i in range(len(objects))])
        return
    proxy, spans = proxy_mesh(objects, "Finish receiver", FINISH_UV, preserve_coordinates=True)
    unwrap(proxy, 8 / size, finish=True)
    scatter_uv(proxy, objects, spans, FINISH_UV)
    source = material.copy()
    proxy.data.materials.clear()
    proxy.data.materials.append(source)
    tree = source.node_tree
    fix_source_coordinates(tree)
    output = next(node for node in tree.nodes if node.type == "OUTPUT_MATERIAL")
    shader = next(node for node in tree.nodes if node.type == "BSDF_PRINCIPLED")
    values = shader_values(tree, shader, output)
    emission = tree.nodes.new("ShaderNodeEmission")
    set_socket(tree, emission.outputs[0], output.inputs["Surface"])

    # The proxy occupies its original world positions for the edge-wear and short-range AO rays.
    for obj in objects:
        obj.hide_render = True
    image = rgb_image("Linear finish bake", size, data=True)
    maps = {}
    ao = tree.nodes.new("ShaderNodeAmbientOcclusion")
    ao.samples = 12
    ao.inputs["Distance"].default_value = 0.015
    orm = tree.nodes.new("ShaderNodeCombineColor")
    tree.links.new(ao.outputs["AO"], orm.inputs["Red"])
    pub.connect(tree, values["Roughness"], orm.inputs["Green"])
    pub.connect(tree, values["Metallic"], orm.inputs["Blue"])
    for kind, color, samples in (("BaseColor", values["Base Color"], 12),
                                 ("ORM", orm.outputs[0], 24)):
        data = emit_bake(scene, proxy, source, image, emission, color, FINISH_UV, samples)
        if kind == "ORM":
            valid = data[:, :, 1] > 0
            rough = data[:, :, 1]
            if not valid.any():
                raise RuntimeError(f"Empty finish bake on {material.name}")
            if "oak" in material.name.lower() or "plank floor" in material.name:
                mean = rough[valid].mean()
                # The exported wax/oil finish needs the same contrast as the source grain.
                std = rough[valid].std()
                rough[valid] = np.clip(mean + (rough[valid] - mean) * max(1, 0.085 / max(std, 0.001)),
                                       0.08, 0.94)
            print(f"  Roughness std {rough[valid].std():.3f}", flush=True)
            data[~valid] = (1, np.median(rough[valid]), np.median(data[:, :, 2][valid]))
        maps[kind] = baked_texture(cache / f"{suffix}_{kind}.png", data, color=kind == "BaseColor")

    if shader.inputs["Coat Weight"].default_value:
        data = emit_bake(scene, proxy, source, image, emission, values["Coat Roughness"], FINISH_UV, 4)
        data = data.reshape(size // 2, 2, size // 2, 2, 3).mean((1, 3))
        maps["CoatRoughness"] = baked_texture(cache / f"{suffix}_CoatRoughness.png", data)
    if material.name == "Brushed brass with crevice oxide":
        # Blender's tangent generator requires triangle or quad caps.
        activate([proxy])
        modifier = proxy.modifiers.new("Triangulate bake caps", "TRIANGULATE")
        modifier.min_vertices = 5
        bpy.ops.object.modifier_apply(modifier=modifier.name)
        data = bake_brass_direction(scene, proxy, source, image, emission, values["Metallic"])
        maps["Anisotropy"] = baked_texture(cache / f"{suffix}_Anisotropy.png", data)

    # NORMAL writes in the finish UV basis. The source normal nodes still sample the original UV.
    set_socket(tree, shader.outputs[0], output.inputs["Surface"])
    proxy.data.uv_layers[FINISH_UV].active_render = True
    scene.cycles.samples = 4
    bake(scene, proxy, [source], image, "NORMAL", FINISH_UV, 8)
    normal = pixels(image)[:, :, :3]
    normal[normal[:, :, 2] <= 0] = (0.5, 0.5, 1)
    maps["Normal"] = baked_texture(cache / f"{suffix}_Normal.png", normal)
    bpy.data.images.remove(image)
    remove_proxy(proxy)
    coords = []
    for obj in objects:
        values = np.empty(len(obj.data.loops) * 2, dtype=np.float32)
        obj.data.uv_layers[FINISH_UV].uv.foreach_get("vector", values)
        coords.append(values)
    np.savez_compressed(saved, objects=[obj.name for obj in objects], maps=list(maps),
                        **{f"uv_{i}": values for i, values in enumerate(coords)})
    finish_objects(material, objects, maps, coords)


def finish_objects(material, objects, maps, coords):
    result = install_finish(material, maps)
    replace_material(objects, material, result)
    for obj, values in zip(objects, coords):
        obj.hide_render = False
        uv = obj.data.uv_layers
        uv[SOURCE_UV].uv.foreach_set("vector", values)
        if FINISH_UV in uv:
            uv.remove(uv[FINISH_UV])
        uv.active = uv[SOURCE_UV]
        uv[SOURCE_UV].active_render = True


def bake_artwork(scene, material, cache):
    """Flatten printed artwork at its canonical UV, including the authored crop and ground."""
    source = material.copy()
    tree = source.node_tree
    shader = next(node for node in tree.nodes if node.type == "BSDF_PRINCIPLED")
    old = next(node for node in tree.nodes if node.type == "OUTPUT_MATERIAL")
    value = socket_source(shader.inputs["Base Color"])
    emit = tree.nodes.new("ShaderNodeEmission")
    tree.links.new(emit.outputs[0], old.inputs["Surface"])
    shape = pub.Assembly(scene, "Temporary artwork bake")
    plane = shape.mesh("Artwork receiver", [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)],
                       [(0, 1, 2, 3)], [[(0, 0), (1, 0), (1, 1), (0, 1)]], source)
    size = 384 if material.name.startswith("Backlit ") else 192
    image = rgb_image("Printed artwork", size, data=True)
    rgb = emit_bake(scene, plane, source, image, emit, value, SOURCE_UV, 1)
    texture = baked_texture(cache / f"Print_{material.name.replace('/', '_')}.png", rgb, color=True)
    bpy.data.images.remove(image)
    remove_proxy(plane)
    bpy.data.collections.remove(shape.collection)
    result, tree, shader = make_material(material)
    color = pub.image_node(tree, texture).outputs["Color"]
    tree.links.new(color, shader.inputs["Base Color"])
    if shader.inputs["Emission Strength"].default_value:
        tree.links.new(color, shader.inputs["Emission Color"])
    return result


def simplify_surface(material):
    result, tree, shader = make_material(material)
    name = result.name
    if name == "Finger-marked cooler door glass":
        shader.inputs["Base Color"].default_value = (1, 1, 1, 1)
        shader.inputs["Roughness"].default_value = 0
    elif shader.inputs["Transmission Weight"].default_value:
        glass_finish = {
            "Condensed amber bottle glass": ("613b19", 0.38, 0.15),
            "Condensed green bottle glass": ("2c481f", 0.38, 0.15),
            "Amber spirit glass": ("6b3812", 0.44, 0.15),
            "Emerald spirit glass": ("285836", 0.40, 0.15),
            "Amber beer fill": ("a75616", 0.82, 0.18),
            "Golden spirit fill": ("b57424", 0.76, 0.16),
            "Red aperitif fill": ("9e3617", 0.78, 0.18),
            "Polished drinking glass": ("dce4d7", 0.20, 0.095),
        }.get(name)
        if glass_finish:
            color, alpha, roughness = glass_finish
            shader.inputs["Base Color"].default_value = pub.rgba(color)
            shader.inputs["Alpha"].default_value = alpha
            shader.inputs["Roughness"].default_value = roughness
            shader.inputs["Transmission Weight"].default_value = 0
    return result


def bake_materials(scene, meshes, cache):
    groups = defaultdict(list)
    for obj in meshes:
        for material in {slot.material for slot in obj.material_slots if slot.material is not None}:
            groups[material].append(obj)
    for material, objects in sorted(groups.items(), key=lambda group: (
            group[0].name != "Brushed brass with crevice oxide", group[0].name)):
        if material.name == pub.STREET_MATERIAL:
            # Its authored UVs and sRGB image already feed glTF's emissive texture.
            continue
        size = HERO_ATLASES.get(material.name)
        if size:
            bake_finish(scene, material, objects, size, cache)
        elif any(node.type == "TEX_IMAGE" for node in material.node_tree.nodes) and any(
                node.type == "TEX_IMAGE" and node.extension == "CLIP" for node in material.node_tree.nodes):
            replace_material(objects, material, bake_artwork(scene, material, cache))
        else:
            replace_material(objects, material, simplify_surface(material))


def batch_meshes(scene):
    """Bound draw calls while preserving the transforms that Three.js controls."""
    groups = defaultdict(list)
    keep = {"Chalkboard_Face", "Single seamless curved brass bridge",
            "Bullnose oak plank slab with drip tray recess"}
    for obj in scene.objects:
        if obj.type == "MESH" and obj.vertex_groups:
            # The bevels are applied. Their interpolation-only groups have no glTF role.
            obj.vertex_groups.clear()
        if obj.type != "MESH" or obj.name in keep or obj.name.startswith(("TapLens_", "JABRIEL'S")):
            continue
        if obj.get("dynamic"):
            continue
        collection = obj.users_collection[0].name.partition(" | ")[2]
        root = obj.parent
        while root is not None and root.name != "Cooler_BackgroundStock":
            root = root.parent
        materials = tuple(slot.material.name for slot in obj.material_slots)
        groups[collection, root, materials].append(obj)

    for (collection, root, materials), objects in groups.items():
        target = objects[0]
        if len(objects) > 1:
            matrix = target.matrix_world.copy()
            target.parent = root
            target.matrix_world = matrix
            target.name = f"{collection} | {materials[0]}"
            activate(objects)
            bpy.ops.object.join()
    for obj in tuple(scene.objects):
        if obj.type == "EMPTY" and not obj.children and not obj.name.startswith("CoolerSlot_"):
            bpy.data.objects.remove(obj, do_unlink=True)

    for obj in [o for o in scene.objects if o.type == "MESH"]:
        obj.data.uv_layers.active = obj.data.uv_layers[SOURCE_UV]
        if any(p.loop_total > 4 for p in obj.data.polygons):
            if obj.data.users > 1:
                obj.data = obj.data.copy()
            activate([obj])
            modifier = obj.modifiers.new("Triangulate caps for glTF tangents", "TRIANGULATE")
            modifier.min_vertices = 5
            if hasattr(modifier, "keep_custom_normals"):
                modifier.keep_custom_normals = True
            bpy.ops.object.modifier_apply(modifier=modifier.name)
    for obj in scene.objects:
        obj.name = re.sub(r"[^\w]+", "_", obj.name).strip("_")


def y_up(vector):
    return [float(vector[0]), float(vector[2]), float(-vector[1])]


def camera_pose(camera):
    position = camera.matrix_world.translation
    target = camera["look_at"]
    fov = 2 * atan(camera.data.sensor_width / (2 * camera.data.lens * CAMERA_ASPECT))
    return {
        "node": camera.name, "position": y_up(position), "target": y_up(target),
        "up": y_up(camera.matrix_world.to_quaternion() @ Vector((0, 1, 0))),
        "verticalFovDegrees": degrees(fov), "aspect": CAMERA_ASPECT,
        "near": camera.data.clip_start, "far": camera.data.clip_end,
    }


def manifest(scene, shots, doors):
    upper = bpy.data.objects["Cooler_BackgroundStock"]
    board = bpy.data.objects["Chalkboard_Face"]
    return {
        "version": 1,
        "coordinateSystem": "right-handed Y-up meters",
        "model": "jabriels-pub.glb",
        "cameras": {key: camera_pose(camera) for key, camera in shots.items()},
        "inspectOffsets": {
            "tap": {"position": [0, 0.10, -0.43], "target": [0, 0.015, 0]},
            "fridge": {"position": [0, 0.19, -0.43], "target": [0, 0.10, 0]},
            "board": {"position": [0, 0.02, -0.62], "target": [0, 0, 0]},
        },
        "doors": [{"node": door.name, "axis": [0, 1, 0],
                   "position": y_up(door.matrix_world.translation), "closedRadians": 0,
                   "openRadians": radians(105) * direction}
                  for door, direction in zip(doors, (-1, 1))],
        "coolerSlots": [f"CoolerSlot_{index}" for index in range(12)],
        "coolerBackgroundStock": upper.name,
        "tapLenses": [f"TapLens_{index}" for index in range(6)],
        "chalkboardFace": board.name,
        "lightmap": {
            "uri": "pub_lightmap.hdr", "size": [2048, 2048], "texCoord": 1, "flipY": False,
            "colorSpace": "LinearSRGBColorSpace", "pass": "Diffuse Direct + Indirect",
            "meshes": sorted(obj.name for obj in scene.objects if obj.get("lightmap")),
        },
        "environment": {
            "uri": "pub_env.hdr", "size": [1024, 512], "flipY": True,
            "mapping": "EquirectangularReflectionMapping",
            "position": y_up((pub.TAP_CENTER, 0.82, 1.35)), "usage": "specular",
        },
        "lookDevelopment": {"viewTransform": "AgX", "exposureEV": 0.20, "whiteBalanceKelvin": 3800},
    }


def board_camera(scene):
    board = bpy.data.objects["Chalkboard_Face"]
    bpy.context.view_layer.update()
    target = board.matrix_world @ Vector((0, 0.006, 0.025))
    return pub.camera(pub.Assembly(scene, "Gate 3A board camera"), "Chalkboard detail",
                      target + Vector((0, 1.65, 0.03)), target, 31, target, 4.0)


def export_model(scene, shots, doors, output):
    batch_meshes(scene)
    bpy.context.view_layer.update()
    data = manifest(scene, shots, doors)
    # Camera yfov is calculated for the exact 16:9 Gate 2 framing in the manifest.
    scene.render.resolution_x, scene.render.resolution_y = 1600, 900
    with TemporaryDirectory(prefix="pub-glb-", dir=output.parent) as directory:
        raw_glb = Path(directory) / "blender.glb"
        result = bpy.ops.export_scene.gltf(
            filepath=str(raw_glb), export_format="GLB", export_image_format="WEBP",
            export_image_quality=92, export_extras=True, export_cameras=True, export_yup=True,
            export_texcoords=True, export_normals=True, export_tangents=True, export_animations=False,
            export_meshopt_compression_enable=True, export_lights=False,
        )
        if "FINISHED" not in result:
            raise RuntimeError(f"glTF export failed: {result}")
        subprocess.run(["node", str(pub.HERE / "pack_pub.mjs"), str(raw_glb),
                        str(output / data["model"])], check=True)
    (output / "pub_manifest.json").write_text(json.dumps(data, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stage", choices=("all", "overview", "environment", "layout", "gi", "glb"),
                        default="all")
    parser.add_argument("--output", type=Path, default=pub.ROOT / "public" / "pub")
    parser.add_argument("--layout", type=Path, help="Read or write a shared lightmap layout .blend")
    parser.add_argument("--material-cache", type=Path,
                        help="Resume finish bakes for the same layout and scene source")
    parser.add_argument("--gi-samples", type=int, default=128)
    parser.add_argument("--supersample", type=int, choices=(1, 2), default=2)
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else [])
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)

    bpy.ops.wm.read_factory_settings(use_empty=True)
    if args.layout and args.stage in {"gi", "glb"}:
        bpy.ops.wm.open_mainfile(filepath=str(args.layout.resolve()))
        scene = bpy.context.scene
        shots = {obj["pubCamera"]: obj for obj in scene.objects if obj.get("pubCamera")}
        if not shots:
            shots = {key: bpy.data.objects[name] for key, name in (
                ("overview", "Three-quarter overview 29 mm"),
                ("tap", "Tap bridge detail"),
                ("fridge", "Open cooler straight on"),
            )}
            shots["board"] = board_camera(scene)
        doors = tuple(bpy.data.objects[f"CoolerDoor_{side}_Pivot"] for side in ("L", "R"))
        meshes = [obj for obj in scene.objects if obj.type == "MESH"]
        dynamic = {obj for obj in meshes if obj.get("dynamic")}
        static = [obj for obj in meshes if obj.get("lightmap")]
    else:
        scene, gate_2_shots, doors = pub.build_scene(web_geometry=args.stage not in {"overview", "environment"})
        pub.configure_render(scene)
        if args.stage in {"overview", "all"}:
            render_overview(scene)
        if args.stage == "overview":
            return
        if args.stage == "environment":
            bpy.data.collections["06b | Gate 2 removable cooler drinks"].hide_render = True
            render_environment(scene, output)
            return
        meshes, dynamic = setup_export(scene, doors)
        shots = dict(zip(("overview", "tap", "fridge"), gate_2_shots.values()))
        shots["board"] = board_camera(scene)
        for key, obj in shots.items():
            obj["pubCamera"] = key
        static = lightmap_layout(meshes, dynamic)
        if args.stage == "layout":
            if args.layout is None:
                parser.error("--layout PATH is required for the layout stage")
            bpy.ops.file.pack_all()
            bpy.ops.wm.save_as_mainfile(filepath=str(args.layout.resolve()))
            return

    if args.stage == "all":
        render_environment(scene, output)
        scene.camera = shots["overview"]
    if args.stage in {"all", "gi"}:
        bake_lightmap(scene, static, dynamic, output, args.gi_samples, args.supersample)
    if args.stage in {"all", "glb"}:
        with TemporaryDirectory(prefix="pub-materials-", dir=output.parent) as directory:
            cache = args.material_cache.resolve() if args.material_cache else Path(directory)
            cache.mkdir(parents=True, exist_ok=True)
            bake_materials(scene, meshes, cache)
            export_model(scene, shots, doors, output)


if __name__ == "__main__":
    main()
