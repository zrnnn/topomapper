import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	worker: { format: 'es' },
	optimizeDeps: {
		// Lazy worker imports must not trigger a reload during a map job.
		noDiscovery: true,
		include: [
			'@mapbox/vector-tile', '@tarikjabiri/dxf', 'earcut', 'jszip',
			'manifold-3d', 'maplibre-gl', 'pbf', 'polygon-clipping',
			'three', 'three/addons/controls/OrbitControls.js', 'three/addons/loaders/GLTFLoader.js'
		]
	},
	server: { watch: { ignored: ['**/build/**'] } },
	plugins: [sveltekit()]
});
