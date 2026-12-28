plugins {
    id("com.android.library") version "9.5.3"
    `maven-publish`
}

group = "com.panewslab"
version = "1.14.1"

android {
    namespace = "com.panewslab.metrics"
    compileSdk = 35
    defaultConfig { minSdk = 23 }
    sourceSets.named("main") { manifest.srcFile("manifest.xml") }
    publishing {
        singleVariant("release") { withSourcesJar() }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20261213")
}

publishing {
    repositories {
        maven {
            name = "distribution"
            url = uri(layout.buildDirectory.dir("maven"))
        }
    }
    publications {
        register<MavenPublication>("release") {
            artifactId = "metrics-android"
            afterEvaluate { from(components["release"]) }
            pom {
                name.set("Metrics Android")
                description.set("Product analytics, sessions and crash reporting for Android")
                url.set("https://github.com/panewslab/metrics-sdk")
            }
        }
    }
}
