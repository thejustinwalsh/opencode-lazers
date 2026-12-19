// Native clock-driven dots follow the same cubic paths as the vector connector layer.
// Ten bounded wires × six floats, then three theme-color channels.
@fragment
fn fs_main(in: RuneShaderIn) -> @location(0) vec4<f32> {
    var alpha = 0.0;
    for (var i: u32 = 0u; i < 10u; i = i + 1u) {
        let offset = i * 6u;
        let opacity = rune_param(offset + 5u);
        if (opacity > 0.0) {
            let start = vec2<f32>(rune_param(offset), rune_param(offset + 3u));
            let end = vec2<f32>(rune_param(offset + 2u), rune_param(offset + 4u));
            let mx = rune_param(offset + 1u);
            let period = max(distance(start, end) / 90.0, 0.25);
            let position = in.uv * u_rune.size;
            for (var dot: u32 = 0u; dot < 2u; dot = dot + 1u) {
                let t = fract(u_rune.time / period + f32(i) * 0.19 + f32(dot) * 0.5);
                let u = 1.0 - t;
                let point = u * u * u * start + 3.0 * u * u * t * vec2<f32>(mx, start.y)
                    + 3.0 * u * t * t * vec2<f32>(mx, end.y) + t * t * t * end;
                let coverage = 1.0 - smoothstep(1.3, 2.2, distance(position, point));
                alpha = max(alpha, coverage * opacity);
            }
        }
    }
    let color = vec3<f32>(rune_param(60u), rune_param(61u), rune_param(62u));
    return rune_from_srgb(vec4<f32>(color, alpha));
}
